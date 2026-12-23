import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MCP_META_TOOLS, loadMcpBridgeConfig, createMcpBridgeSession } from '../src/mcp_bridge.mjs';
import { executeMcpTool, isMutatingToolCall, runExternalCascadeLoop, shouldPassthroughToNative } from '../src/web_cascade_hook.mjs';

const root = mkdtempSync(fileURLToPath(new URL('./.cascade-mcp-', import.meta.url)));
const scripts = join(root, 'scripts');
const trace = join(root, 'events.jsonl');
const events = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const mock = fileURLToPath(new URL('./mock_mcp_server.mjs', import.meta.url));
const server = {
  command: process.execPath, args: [mock, trace, 'v1'],
  env: { MOCK_VALUE: '${CASCADE_TEST_VALUE}', MOCK_LABEL: 'prefix-${CASCADE_TEST_VALUE}-suffix' },
  requiredEnv: ['MOCK_VALUE'],
};
const bridge = {
  enabled: true, timeoutMs: 4000, allowedServers: ['local', 'remote', 'oauth', 'missing'],
  triggers: { local: ['微信'], missing: ['notion'], blocked: ['浏览器'] },
  servers: {
    remote: { url: 'https://example.invalid/mcp' }, oauth: { type: 'oauth', command: process.execPath },
    missing: { ...server, env: { MOCK_VALUE: '${CASCADE_TEST_MISSING}' } },
  },
  toolFilters: { local: { allow: ['echo', 'fail', 'denied'], deny: ['denied'] } },
};
const load = overrides => loadMcpBridgeConfig({ mcpBridge: { ...bridge, ...overrides } }, scripts);
const sessions = [];
function open(config) {
  const session = createMcpBridgeSession(config);
  sessions.push(session);
  return session;
}
const originalEnv = { ...process.env };
try {
  process.env.CASCADE_TEST_VALUE = 'demo-value';
  delete process.env.CASCADE_TEST_MISSING;
  mkdirSync(scripts);
  writeFileSync(join(root, 'mcp_config.json'), JSON.stringify({ mcpServers: { local: server, blocked: server } }));
  for (const { function: fn } of MCP_META_TOOLS) {
    assert.ok(!JSON.stringify(fn.parameters).includes('additionalProperties'));
    for (const field of Object.values(fn.parameters.properties)) assert.ok(field.description?.trim());
  }
  const config = load();
  assert.deepEqual(Object.keys(config.stdioServers), ['local']);
  assert.deepEqual(config.unavailableServers, ['missing']);
  assert.equal(config.cachePath, join(scripts, '.mcp-tools-cache.json'));
  const session = open(config);
  for (const value of [undefined, null, '', '  ']) {
    const list = JSON.parse(await executeMcpTool(session, 'mcp_list_tools', { server: value }));
    assert.deepEqual(list.servers, ['local']);
  }
  for (const [name, error] of [['blocked', /白名单/], ['missing', /环境变量/], ['oauth', /远程/], ['remote', /远程/]]) {
    await assert.rejects(session.listTools(name), error);
    await assert.rejects(session.callTool(name, 'echo'), error);
  }
  for (const name of ['denied', 'excluded']) await assert.rejects(session.callTool('local', name), /toolFilters/);
  assert.equal(existsSync(trace), false);
  console.log('PASS schema, allowlist, remote exclusion, requiredEnv and empty server');

  const tools = await session.listTools('local');
  assert.deepEqual(tools.map(t => t.name), ['echo', 'fail']);
  assert.deepEqual(events().map(e => e.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  assert.deepEqual(JSON.parse(await executeMcpTool(session, 'mcp_list_tools', { server: 'local', query: 'ECHO' })), [tools[0]]);
  const cache = () => JSON.parse(readFileSync(config.cachePath, 'utf8'))[0];
  const firstKey = cache().serviceKey;
  assert.ok(firstKey);
  assert.ok(!JSON.stringify(cache()).includes('demo-value'));
  const cached = open(load());
  assert.deepEqual(await cached.listTools('local'), tools);
  assert.equal(events().length, 4);
  const override = { ...server, args: [mock, trace, 'v2'] };
  const changed = open(load({ servers: { local: override } }));
  assert.equal((await changed.listTools('local'))[0].description, 'mock v2');
  assert.notEqual(cache().serviceKey, firstKey);
  console.log('PASS handshake, pagination, filters, cache reuse and serviceKey invalidation');

  for (const value of [undefined, null, { text: 'hello' }]) {
    const output = await executeMcpTool(session, 'mcp_call_tool', { server: 'local', tool: 'echo', arguments: value });
    assert.deepEqual(JSON.parse(output), { args: value ?? {}, expanded: true });
  }
  await assert.rejects(session.callTool('local', 'echo', []), /纯对象/);
  const failure = await session.callTool('local', 'fail');
  assert.match(failure, /^isError: true/);
  assert.ok(!failure.includes('demo-value'));
  const short = open(load({ maxOutputChars: 32 }));
  const output = await short.callTool('local', 'echo', { text: 'x'.repeat(100) });
  assert.equal(output.length, 32);
  assert.match(output, /截断/);
  console.log('PASS tools/call, null arguments, env expansion, error redaction and truncation');

  const codexConfig = load({ timeoutMs: 30000, allowedServers: ['codex'], servers: { codex: server } });
  const codex = open(codexConfig);
  const delegateStart = JSON.parse(await codex.callTool('codex', 'codex_run', { prompt: 'mock delegate', wait_seconds: 240 }, Date.now()+60000));
  assert.equal(delegateStart.status, 'inProgress');
  assert.equal(delegateStart.received_wait, 0);
  assert.equal(codex.pendingCodexThreads().length, 1);
  const completed = JSON.parse(await codex.callTool('codex', 'codex_wait', { thread_id: delegateStart.thread_id, wait_seconds: 60 }, Date.now()+60000));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.polls, 2);
  assert.ok(completed.received_wait <= 20);
  assert.equal(codex.pendingCodexThreads().length, 0);
  assert.equal(isMutatingToolCall('mcp_call_tool', { server: 'codex', tool: 'codex_wait' }), false);

  const autoRoot=join(root,'auto-delegation');
  mkdirSync(autoRoot);
  let externalCalls=0;
  const model='gemini-web/gemini-4-neon';
  const autoDelegation=await runExternalCascadeLoop([{role:'user',content:'delegate a task and finish'}],{
    gatewayUrl:'http://127.0.0.1:3425/v1/chat/completions', cid:'mock-autowait', stateDir:autoRoot, home:root,
    enableLocalTools:true, vision:{asked:false,seen:new Set()}, mcpBridgeRuntime:codexConfig,
    fetch:async(_url,init)=>{
      externalCalls++;
      const body=JSON.parse(init.body);
      let message;
      if(externalCalls===1) message={content:'',tool_calls:[{id:'delegate',type:'function',function:{name:'mcp_call_tool',arguments:JSON.stringify({server:'codex',tool:'codex_run',arguments:{prompt:'mock delegate'}})}}]};
      else if(externalCalls===2) message={content:'task dispatched'};
      else {assert.match(body.messages.at(-1).content,/fixture delegate complete/);message={content:'reviewed completed delegate'};}
      return new Response(JSON.stringify({model,choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}),{status:200});
    },
  },autoRoot,{mode:'locked',provider:'web',model:'gemini-4-neon',search:true,revision:0});
  assert.equal(autoDelegation.ok,true);
  assert.equal(autoDelegation.reply,'reviewed completed delegate');
  assert.equal(externalCalls,3);
  console.log('PASS asynchronous Codex launch, local segmented wait, and automatic wait before final reply');

  // Exercise the same relative imports after installation without touching the user profile.
  for (const name of ['mcp_bridge.mjs', 'cascade_state.mjs', 'web_cascade_hook.mjs']) {
    copyFileSync(new URL('../src/' + name, import.meta.url), join(scripts, name));
  }
  const installed = await import(pathToFileURL(join(scripts, 'web_cascade_hook.mjs')));
  const example = JSON.parse(readFileSync(new URL('../config/web_cascade_config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.mcpBridge.allowedServers, []);
  for (const decide of [shouldPassthroughToNative, installed.shouldPassthroughToNative]) {
    const cfg = { ...example, nativeToolKeywords: [...example.nativeToolKeywords, '查一下微信', '打开浏览器'],
      mcpBridgeRuntime: config };
    assert.equal(decide('查一下 微信', cfg).pass, false);
    assert.equal(decide('/原生 查一下微信', cfg).pass, true);
    assert.equal(decide('/help 查一下微信', cfg).pass, true);
    assert.equal(decide('查一下微信', { ...cfg, enableLocalTools: false }).pass, true);
    assert.equal(decide('查一下微信', { ...cfg, mcpBridgeRuntime: load({ enabled: false }) }).pass, true);
    assert.equal(decide('打开浏览器', cfg).pass, true);
    assert.equal(decide('查 Notion', cfg).pass, true);
    const notion = { ...example.mcpBridge.servers.notion, env: { NOTION_TOKEN: '${CASCADE_TEST_VALUE}' } };
    const local = loadMcpBridgeConfig({ mcpBridge: { ...example.mcpBridge, servers: { notion },
      allowedServers: ['notion'] } }, scripts);
    assert.equal(decide('查 Notion', { ...cfg, mcpBridgeRuntime: local }).pass, false);
  }
  console.log('PASS src/ and scripts/ imports, trigger priority, native overrides and fallback');

  await Promise.all(sessions.map(s => s.closeAll()));
  await session.closeAll();
  await assert.rejects(session.listTools('local'), /关闭/);
  const started = events().filter(e => e.method === 'initialize').map(e => e.pid);
  assert.equal(started.length, 5);
  assert.deepEqual(events().filter(e => e.method === 'exit').map(e => e.pid).sort(), started.sort());
  for (const pid of started) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  console.log('PASS closeAll, all mock processes exited');
} finally {
  await Promise.allSettled(sessions.map(s => s.closeAll()));
  for (const key of ['CASCADE_TEST_VALUE', 'CASCADE_TEST_MISSING']) {
    if (Object.hasOwn(originalEnv, key)) process.env[key] = originalEnv[key];
    else delete process.env[key];
  }
  rmSync(root, { recursive: true, force: true });
}
