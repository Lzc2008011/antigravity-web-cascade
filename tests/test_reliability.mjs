import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testHome = mkdtempSync(join(tmpdir(), 'cascade-reliability-'));
const originalHome = process.env.WEB_CASCADE_HOME;
const originalLog = process.env.WEB_CASCADE_LOG_PATH;
process.env.WEB_CASCADE_HOME = testHome;
process.env.WEB_CASCADE_LOG_PATH = join(testHome, 'hook.log');

const hook = await import('../src/web_cascade_hook.mjs');
const { classifyGatewayFailure, isRetryableGatewayFailure, isMutatingToolCall, evaluateRepeatedAction, runExternalCascadeLoop } = hook;

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[String(name).toLowerCase()] || '' },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  };
}

function responseHeaders(values = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => values[String(name).toLowerCase()] || '' },
    async text() { return '{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'; },
  };
}

function loadDockRuntime(root, fetchImpl, clock) {
  const scripts = join(root, '.gemini', 'config', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(root, '.config', 'magpie'), { recursive: true });
  writeFileSync(join(root, '.config', 'magpie', 'quotas.json'), '{}');
  const source = readFileSync(new URL('../patches/dock-source.js', import.meta.url), 'utf8');
  class StubDate extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else super(clock.now);
    }
  }
  StubDate.now = () => clock.now;
  StubDate.parse = Date.parse;
  StubDate.UTC = Date.UTC;
  const factory = new Function(
    'process', 'homedir', 'join', 'statSync', 'readFileSync', 'cascadeOpen', 'cascadeRead',
    'cascadeClose', 'cascadeMkdirSync', 'cascadeWriteFileSync', 'Buffer', 'fetch', 'Date',
    `${source}\nreturn cascadeDockRuntime;`,
  );
  return factory(
    { env: { WEB_CASCADE_HOME: root } },
    () => root,
    join,
    statSync,
    readFileSync,
    () => 0,
    () => 0,
    () => {},
    mkdirSync,
    writeFileSync,
    Buffer,
    fetchImpl,
    StubDate,
  );
}

try {
  const now = Date.UTC(2026, 11, 21, 2, 0, 0);
  const rph = classifyGatewayFailure({
    status: 429,
    now,
    payload: { error: { code: 'ip_slot_full', type: 'rate_limit', message: 'rph limit reached' } },
  });
  assert.equal(rph.kind, 'rph');
  assert.equal(rph.until, 0);
  assert.equal(rph.message, '本机 Gemini Web 后端单 IP 每小时请求上限已满（账号仍有余量），需等待过去 1 小时内的请求逐步释放，未切换模型');
  assert.equal(rph.probeMessage, '本机 RPH 上限已满（等滚动小时释放）');
  assert.doesNotMatch(`${rph.message} ${rph.probeMessage}`, /2\s*分钟|120000/);

  const rpm = classifyGatewayFailure({ status: 429, now, error: '{"error":{"code":"per minute limit"}}' });
  assert.equal(rpm.kind, 'rpm');
  assert.match(rpm.message, /每分钟速率限制（RPM）/);
  assert.match(rpm.probeMessage, /RPM/);
  assert.equal(rpm.until, 0);

  const resetAt = now + 75 * 60 * 1000;
  const quota = classifyGatewayFailure({
    status: 429,
    now,
    quotaUntil: resetAt,
    payload: { error: { code: 'usage_limit', message: 'quota exhausted' } },
  });
  assert.equal(quota.kind, 'quota');
  assert.equal(quota.until, resetAt);
  assert.match(quota.message, /恢复/);
  assert.doesNotMatch(quota.message, /未返回精确恢复时间/);

  const unknown429 = classifyGatewayFailure({ status: 429, now, payload: { error: { type: 'rate_limit' } } });
  assert.equal(unknown429.cooldown, true);
  assert.equal(unknown429.until, 0);
  assert.match(unknown429.message, /未返回精确恢复时间/);
  assert.doesNotMatch(unknown429.message, /2\s*分钟|120000/);

  const resetTextWithoutClock = classifyGatewayFailure({ status: 429, now, error: 'usage limit; resets in 2 minutes' });
  assert.equal(resetTextWithoutClock.until, 0);
  const explicitRetry = classifyGatewayFailure({ status: 429, now, retry: '120', error: 'usage limit' });
  assert.equal(explicitRetry.until, now + 120000);
  assert.ok(hook.parseRetryAfterMs('120', now) === 120000);
  console.log('PASS error classification: RPH, RPM, quota reset, unknown 429 and real Retry-After');

  const readOnlyCommands = [
    'Get-Content C:\\temp\\a.txt',
    'Get-ChildItem -Force',
    'Select-String -Pattern x -Path a.txt',
    'Get-FileHash -Algorithm SHA256 a.txt',
    'Test-Path C:\\temp\\a.txt',
    'git status --short',
    'git log -1',
    'git diff -- src',
    'node --check src/app.mjs',
    'magpie quota gemini-web',
    'magpie status',
    'magpie models',
    'magpie log',
    'rg -n pattern src',
    'where.exe node',
  ];
  for (const command of readOnlyCommands) {
    assert.equal(isMutatingToolCall('run_command', { command }), false, command);
  }
  for (const command of ['Set-Content a.txt x', 'Get-Content a.txt > b.txt', 'Remove-Item a.txt', 'Copy-Item a b', 'Move-Item a b', 'New-Item a', 'run WriteAllText', 'python script.py']) {
    assert.equal(isMutatingToolCall('run_command', { command }), true, command);
  }
  for (const tool of ['list_items', 'get_status', 'search_pages', 'read_file', 'threads_detail', 'stats_diff']) {
    assert.equal(isMutatingToolCall('mcp_call_tool', { tool }), false, tool);
  }
  for (const tool of ['write_file', 'delete_page', 'create_record', 'send_message', 'run_command', 'get_and_update']) {
    assert.equal(isMutatingToolCall('mcp_call_tool', { tool }), true, tool);
  }
  assert.equal(isMutatingToolCall('edit_file', {}), true);
  assert.equal(isMutatingToolCall('write_file', {}), true);
  assert.equal(evaluateRepeatedAction({ mutation: false, repeated: true }).blocked, false);
  let repeatState = null;
  for (let count = 1; count <= 2; count++) {
    const decision = evaluateRepeatedAction({ mutation: true, repeated: true, signature: 'write:a', state: repeatState });
    repeatState = decision.state;
    assert.equal(decision.blocked, true);
    assert.equal(decision.abort, false);
    assert.equal(decision.message, '与本轮已执行写操作完全相同，已跳过重复执行，请检查当前结果或调整方案继续');
  }
  const third = evaluateRepeatedAction({ mutation: true, repeated: true, signature: 'write:a', state: repeatState });
  assert.equal(third.blocked, true);
  assert.equal(third.abort, true);

  const toolCalls = (id, args) => ({
    choices: [{
      message: {
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'write_file', arguments: JSON.stringify(args) } }],
      },
      finish_reason: 'tool_calls',
    }],
  });
  const softRoot = join(testHome, 'tool-soft');
  mkdirSync(softRoot, { recursive: true });
  const softArgs = { path: 'soft.txt', content: 'one' };
  const softBodies = [];
  let softAttempt = 0;
  const softResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'write once' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: true,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'soft',
      fetch: async (_url, init) => {
        softBodies.push(JSON.parse(init.body));
        softAttempt++;
        return response(200, softAttempt < 4
          ? toolCalls(`soft-${softAttempt}`, softArgs)
          : { choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] });
      },
    },
    softRoot,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(softResult.ok, true);
  assert.equal(softResult.executedTools.length, 1);
  const softTools = softBodies.at(-1).messages.filter(message => message.role === 'tool');
  assert.equal(softTools.length, 3);
  for (const message of softTools.slice(-2)) {
    assert.equal(message.content, '与本轮已执行写操作完全相同，已跳过重复执行，请检查当前结果或调整方案继续');
  }

  const abortRoot = join(testHome, 'tool-abort');
  mkdirSync(abortRoot, { recursive: true });
  const abortArgs = { path: 'abort.txt', content: 'one' };
  let abortAttempt = 0;
  const abortResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'write once' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: true,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'abort',
      fetch: async () => {
        abortAttempt++;
        return response(200, toolCalls(`abort-${abortAttempt}`, abortArgs));
      },
    },
    abortRoot,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(abortResult.ok, false);
  assert.equal(abortResult.error, 'repeated action');
  assert.equal(abortAttempt, 4);
  console.log('PASS repeated action: read-only allowed, two soft skips, third consecutive write aborts');

  const configPaths = [
    new URL('../config/web_cascade_config.example.json', import.meta.url),
  ];
  for (const path of configPaths) {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(config.timeoutMs, 180000);
    assert.equal(config.timeoutRetries, 1);
    assert.equal(config.maxToolRounds, 0);
  }

  const timeoutCalls = [];
  let timeoutAttempt = 0;
  const timeoutResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'hi' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: false,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'test',
      fetch: async (_url, init) => {
        timeoutCalls.push(JSON.parse(init.body).model);
        timeoutAttempt++;
        if (timeoutAttempt === 1) throw new DOMException('aborted', 'AbortError');
        return responseHeaders();
      },
    },
    testHome,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(timeoutResult.ok, true);
  assert.deepEqual(timeoutCalls, ['gemini-web/gemini-4-neon', 'gemini-web/gemini-4-neon']);

  let rphAttempts = 0;
  const rphRetryResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'hi' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: false,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'test',
      fetch: async () => {
        rphAttempts++;
        return response(429, { error: { code: 'ip_slot_full', message: 'rph limit reached' } });
      },
    },
    testHome,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(rphRetryResult.ok, false);
  assert.equal(rphRetryResult.failure.kind, 'rph');
  assert.equal(rphAttempts, 1);
  assert.equal(isRetryableGatewayFailure({ status: 429, error: 'rph limit reached' }), false);
  assert.equal(isRetryableGatewayFailure({ status: 0, error: 'timeout' }), true);

  let quotaAttempts = 0;
  const quotaRetryResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'hi' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: false,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'test',
      fetch: async () => {
        quotaAttempts++;
        return response(429, { error: { code: 'usage_limit', message: 'quota exhausted' } });
      },
    },
    testHome,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(quotaRetryResult.failure.kind, 'quota');
  assert.equal(quotaAttempts, 1);

  let cooldownRequests = 0;
  const activeCooldown = await runExternalCascadeLoop(
    [{ role: 'user', content: 'hi' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: false,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'cooldown',
      fetch: async () => {
        cooldownRequests++;
        return responseHeaders();
      },
    },
    testHome,
    {
      mode: 'locked',
      provider: 'web',
      model: 'gemini-4-neon',
      search: true,
      probe: {
        status: 'cooldown',
        modelId: 'gemini-web/gemini-4-neon',
        message: '账号或模型配额受限（未返回精确恢复时间）',
        at: now,
        until: Date.now() + 60000,
      },
    },
  );
  assert.equal(activeCooldown.ok, false);
  assert.equal(activeCooldown.preflightCooldown, true);
  assert.equal(cooldownRequests, 0);
  console.log('PASS 180s timeout retry: one timeout retried on same model; RPH and quota never retried');

  const markups = readFileSync(new URL('../patches/dock-markup.js', import.meta.url), 'utf8');
  const helperSource = `${markups.split('    const wcTitle')[0]}\nreturn { wcProbeStatusLabel, wcModelStateLabel };`;
  const { wcProbeStatusLabel, wcModelStateLabel } = new Function(helperSource)();
  const noCountdownProbe = { status: 'cooldown', until: 0, message: '本机 RPH 上限已满（等滚动小时释放）' };
  assert.equal(wcProbeStatusLabel(noCountdownProbe), '本机 RPH 上限已满（等滚动小时释放）');
  assert.equal(wcModelStateLabel({ state: '冷却中', until: 0, probeMsg: noCountdownProbe.message }), noCountdownProbe.message);
  assert.doesNotMatch(wcProbeStatusLabel(noCountdownProbe), /2m|冷却\s*·/);

  let concurrentFetches = 0;
  let releaseFetch;
  const gate = new Promise(resolve => { releaseFetch = resolve; });
  const concurrentClock = { now: now };
  const concurrentRuntime = loadDockRuntime(join(testHome, 'concurrent'), async () => {
    concurrentFetches++;
    await gate;
    return responseHeaders();
  }, concurrentClock);
  const route = { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } };
  const firstProbe = concurrentRuntime.probeModel(route, () => {}, false);
  const secondProbe = concurrentRuntime.probeModel(route, () => {}, false);
  assert.equal(firstProbe, secondProbe);
  releaseFetch();
  const [firstResult, secondResult] = await Promise.all([firstProbe, secondProbe]);
  assert.equal(concurrentFetches, 1);
  assert.equal(firstResult.status, 'ok');
  assert.equal(secondResult.status, 'ok');

  let recentFetches = 0;
  const recentClock = { now: now };
  const recentRuntime = loadDockRuntime(join(testHome, 'recent'), async () => {
    recentFetches++;
    return responseHeaders();
  }, recentClock);
  await recentRuntime.probeModel(route, () => {}, false);
  recentClock.now += 5000;
  const reused = await recentRuntime.probeModel(route, () => {}, false);
  assert.equal(reused.status, 'ok');
  assert.equal(recentFetches, 1);
  await recentRuntime.probeModel(route, () => {}, true);
  assert.equal(recentFetches, 2);
  recentClock.now += 10001;
  await recentRuntime.probeModel(route, () => {}, false);
  assert.equal(recentFetches, 3);

  const rphRuntime = loadDockRuntime(join(testHome, 'rph'), async () => response(429, {
    error: { code: 'ip_slot_full', type: 'rate_limit', message: 'rph limit reached' },
  }), { now });
  const rphProbe = await rphRuntime.probeModel(route, () => {}, false);
  assert.equal(rphProbe.status, 'cooldown');
  assert.equal(rphProbe.until, 0);
  assert.equal(rphProbe.message, '本机 Gemini Web 后端单 IP 每小时请求上限已满（账号仍有余量），需等待过去 1 小时内的请求逐步释放，未切换模型');
  const storedRoute = JSON.parse(readFileSync(join(testHome, 'rph', '.gemini', 'config', 'scripts', 'cascade-route.json'), 'utf8'));
  assert.equal(storedRoute.probe.until, 0);
  assert.equal(storedRoute.probe.message, rphProbe.message);
  console.log('PASS dock: in-flight merge, 10s reuse, forced re-probe, RPH until=0 and no-countdown labels');
} finally {
  if (originalHome === undefined) delete process.env.WEB_CASCADE_HOME;
  else process.env.WEB_CASCADE_HOME = originalHome;
  if (originalLog === undefined) delete process.env.WEB_CASCADE_LOG_PATH;
  else process.env.WEB_CASCADE_LOG_PATH = originalLog;
  rmSync(testHome, { recursive: true, force: true });
}
