import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as cascadeState from '../src/cascade_state.mjs';
import { join } from 'node:path';
import { runBeautifyFeatureTests } from './beautify_feature_tests.mjs';

const testHome = mkdtempSync(fileURLToPath(new URL('./.cascade-reliability-', import.meta.url)));
const originalHome = process.env.WEB_CASCADE_HOME;
const originalLog = process.env.WEB_CASCADE_LOG_PATH;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail('Unmocked network request');
process.env.WEB_CASCADE_HOME = testHome;
process.env.WEB_CASCADE_LOG_PATH = join(testHome, 'hook.log');

const hook = await import('../src/web_cascade_hook.mjs');
const {
  classifyGatewayFailure,
  classifyGatewayFailureLive,
  computeProxyCooldown,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  queryLocalProxyStatus,
  sanitizeToolOutputForProvider,
  isRetryableGatewayFailure,
  isTransientGatewayFailure,
  isMutatingToolCall,
  evaluateRepeatedAction,
  buildPromptCacheKey,
  webSessionCachePath,
  sanitizeMessagesForSessionCache,
  trimHistoryWithHysteresis,
  loadWebSessionMessages,
  saveWebSessionMessages,
  clearWebSessionMessages,
  runExternalCascadeLoop,
  probeLockedRoute,
} = hook;

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[String(name).toLowerCase()] || '' },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
    async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
  };
}

function loadDockRuntime(root, fetchImpl, clock, probe = probeLockedRoute) {
  const scripts = join(root, '.gemini', 'config', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(root, '.config', 'magpie'), { recursive: true });
  writeFileSync(join(root, '.config', 'magpie', 'quotas.json'), '{}');
  writeFileSync(join(scripts, 'cascade-route.json'), JSON.stringify(lockedRoute));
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
    'cascadeClose', 'Buffer', 'fetch', 'Date', 'cascadeImport',
    'cascadeExistsSync', 'cascadeWriteFileSync', 'cascadeSpawnSync', 'cascadeSpawn',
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
    Buffer,
    fetchImpl,
    StubDate,
    async path => path.endsWith('cascade_state.mjs') ? cascadeState : { probeLockedRoute: probe },
    existsSync,
    writeFileSync,
    () => assert.fail('unexpected real Magpie CLI process in dock fixture'),
    () => assert.fail('unexpected detached restart process in dock fixture'),
  );
}

function writeAdminFixture(root) {
  const dataDir = join(root, '.local', 'share', 'magpie-gemini-web');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'secrets.json'), JSON.stringify({ adminToken: 'fixture-test-value' }));
}

const lockedRoute = { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, revision: 0 };
const studioRoute = { ...lockedRoute, provider: 'studio' };
const toAuto = { ...lockedRoute, mode: 'auto' };
const studioNeon = 'ai-studio/gemini-4-neon-search';
const studioHelium = 'ai-studio/gemini-helium-search';
const mockGateway = 'http://127.0.0.1:3425/v1/chat/completions';

function writeStudioQuota(root, now, windows = []) {
  const dir = join(root, '.config', 'magpie');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'quotas.json'), JSON.stringify({
    studio: { quota: { provider: 'ai-studio', readAt: new Date(now).toISOString(),
      windows: [{ aside: true, display: '账号就绪' }, ...windows] } },
  }));
}

function reply(model, headers) {
  return response(200, { model, choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }, headers);
}

function modelResponse(model, headers) {
  return async () => reply(model, headers);
}

function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function toolReply(model, calls) {
  return response(200, { model, choices: [{ message: { content: '', tool_calls: calls }, finish_reason: 'tool_calls' }] });
}

function makeFixture(name) {
  const root = join(testHome, name);
  const configRoot = join(root, '.gemini', 'config');
  const stateDir = join(configRoot, 'scripts');
  const routePath = join(stateDir, 'cascade-route.json');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(routePath, JSON.stringify(lockedRoute));
  writeFileSync(join(configRoot, 'web_cascade_config.json'), JSON.stringify({
    enabled: true, autoRepairBeautify: false, gatewayUrl: mockGateway, enableLocalTools: true,
    transientRetryDelaysMs: [],
  }));
  return {
    root, configRoot, stateDir, routePath,
    ask(fetchImpl, options = {}, route = lockedRoute, messages = [{ role: 'user', content: 'please answer' }]) {
      return runExternalCascadeLoop(messages, {
        gatewayUrl: mockGateway,
        cid: name,
        stateDir,
        home: root,
        enableLocalTools: true,
        vision: { asked: false, seen: new Set() },
        started: options.now?.() ?? Date.now(),
        transientRetryDelaysMs: [],
        fetch: fetchImpl,
        ...options,
      }, root, route);
    },
  };
}

function cliMockGateway() {
  let calls = 0;
  return async (_url, init) => {
    calls++;
    const { model } = JSON.parse(init.body);
    if (calls > 2) throw new Error('unexpected replay');
    if (calls === 2) return new Response(JSON.stringify({ error: { message: 'upstream returned no content frame' } }), { status: 502 });
    return new Response(JSON.stringify({
      model, choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [
        { id: 'write', type: 'function', function: { name: 'write_file', arguments: '{"path":"out.txt","content":"once"}' } },
      ] } }],
    }));
  };
}

function runHookProcess(fixture, mockFetchFactory, expectedRequests, lastUserInput = '请把 once 写入 out.txt', options = {}) {
  for (const name of ['web_cascade_hook.mjs', 'mcp_bridge.mjs', 'cascade_state.mjs']) {
    copyFileSync(new URL('../src/' + name, import.meta.url), join(fixture.stateDir, name));
  }
  const preload = `const fixtureFetch = (${mockFetchFactory.toString()})(); globalThis.fetch = (...args) => {
    process.stderr.write('MOCK gateway request\\n');
    return fixtureFetch(...args);
  };`;
  const output = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), join(fixture.stateDir, 'web_cascade_hook.mjs')], {
    cwd: fixture.root, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, WEB_CASCADE_HOME: fixture.root, ...(options.env || {}) },
    input: JSON.stringify({
      conversationId: options.conversationId || 'cli-fixture', cwd: fixture.root, invocationNum: 0, lastUserInput,
      transcriptPath: fixture.transcriptPath,
    }),
  });
  assert.ifError(output.error);
  assert.equal(output.status, 0, output.stderr);
  assert.equal((output.stderr.match(/MOCK gateway request/g) || []).length, expectedRequests, output.stderr);
  return JSON.parse(output.stdout);
}

function recordingGateway() {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    if (process.env.TEST_MODEL_LOG) {
      const fileSystem = process.getBuiltinModule('node:fs');
      fileSystem.appendFileSync(process.env.TEST_MODEL_LOG, body.model + '\n');
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 });
  };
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
  assert.equal(classifyGatewayFailure({status:429,error:'ip_slot_full: rpm limit reached',now}).kind,'rpm');
  assert.equal(classifyGatewayFailure({status:429,error:'ip_slot_full',now}).kind,'local_slot_full');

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

  const emptyFrame = classifyGatewayFailure({
    status: 502,
    now,
    error: 'upstream returned no content frame (raw 213 bytes)',
  });
  assert.equal(emptyFrame.kind, 'upstream_empty_frame');
  assert.equal(emptyFrame.cooldown, true);
  assert.equal(emptyFrame.retryable, false);
  assert.equal(emptyFrame.transient, true);
  assert.equal(emptyFrame.until, 0);
  assert.match(emptyFrame.message, /具体原因未知|原因未知/);
  assert.doesNotMatch(emptyFrame.probeMessage, /上下文|换模型/);

  const streamEof = classifyGatewayFailure({
    status: 502,
    now,
    error: 'StreamGenerate request ended with EOF (HTTP 502)',
  });
  assert.equal(streamEof.kind, 'upstream_empty_frame');
  assert.equal(streamEof.retryable, false);
  const cnResumeEmpty = classifyGatewayFailure({ status: 502, now, error: 'Gemini Web: upstream error: 续接无内容帧（会话可能已失效，raw 214 字节） (HTTP 502)' });
  assert.equal(cnResumeEmpty.kind, 'upstream_empty_frame');
  assert.equal(cnResumeEmpty.retryable, false);

  const proxyCircuit = classifyGatewayFailure({
    status: 503,
    now,
    error: '代理都在熔断冷却中',
  });
  assert.equal(proxyCircuit.kind, 'proxy_circuit');
  assert.equal(proxyCircuit.cooldown, true);
  assert.equal(proxyCircuit.retryable, false);
  assert.equal(proxyCircuit.until, 0);
  assert.doesNotMatch(proxyCircuit.message, /重置代理/);
  assert.doesNotMatch(proxyCircuit.probeMessage, /重置代理/);

  const proxyReset = now + 90000;
  const proxyCircuitWithReset = classifyGatewayFailure({
    status: 503,
    now,
    resetsAt: proxyReset,
    error: 'all proxies are in cooldown',
  });
  assert.equal(proxyCircuitWithReset.kind, 'proxy_circuit');
  assert.equal(proxyCircuitWithReset.until, proxyReset);
  assert.equal(isRetryableGatewayFailure({ status: 0, error: 'upstream returned no content frame' }), false);
  assert.equal(isTransientGatewayFailure({ status: 502, error: 'upstream returned no content frame' }), true);
  assert.equal(isTransientGatewayFailure({ status: 503, error: 'gateway overloaded' }), true);
  assert.equal(isTransientGatewayFailure({ status: 0, error: 'timeout' }), true);
  assert.equal(isTransientGatewayFailure({ status: 503, error: '代理都在熔断冷却中' }), false);
  assert.equal(isTransientGatewayFailure({ status: 401, error: 'unauthenticated' }), false);
  assert.equal(isTransientGatewayFailure({ status: 403, error: 'security challenge' }), false);
  assert.equal(isTransientGatewayFailure({ status: 429, error: 'quota exhausted' }), false);
  assert.deepEqual(DEFAULT_TRANSIENT_RETRY_DELAYS_MS, [8000, 20000]);
  assert.equal(classifyGatewayFailure({ status: 503, error: 'gateway overloaded' }).kind, 'upstream_unavailable');
  console.log('PASS empty-frame, transient gateway and proxy-circuit classification: bounded retry only for transient failures');

  writeAdminFixture(testHome);
  const proxyNow = Date.UTC(2026, 11, 21, 2, 0, 0);
  const proxyFixture = {
    fail_count: 5,
    last_used: Math.floor((proxyNow - 12_000) / 1000),
    last_error: 'upstream returned no content frame',
  };
  const adminFetch = async (url, init = {}) => {
    assert.equal(init.headers?.Authorization, 'Bearer fixture-test-value');
    if (String(url).endsWith('/admin/api/config')) return response(200, { config: { proxy_cooldown_min: 1 } });
    if (String(url).endsWith('/admin/api/proxies')) return response(200, { items: [{ id: 1, enabled: true, ...proxyFixture }] });
    throw new Error('unexpected fixture URL');
  };
  const liveProxyStatus = await queryLocalProxyStatus(
    { geminiWebAdminUrl: 'http://127.0.0.1:8083' },
    { fetchImpl: adminFetch, home: testHome, now: proxyNow },
  );
  assert.equal(liveProxyStatus.available, true);
  assert.equal(liveProxyStatus.inCooldown, true);
  assert.equal(liveProxyStatus.failCount, 5);
  assert.equal(liveProxyStatus.remainingSec, 48);
  assert.equal(liveProxyStatus.cooldownUntil, proxyNow + 48_000);

  const realCooldown = await classifyGatewayFailureLive({
    status: 502,
    now: proxyNow,
    error: 'proxy_unavailable: all configured proxies are in circuit-breaker cooldown',
  }, {
    fetchImpl: adminFetch,
    home: testHome,
    now: proxyNow,
    cfg: { geminiWebAdminUrl: 'http://127.0.0.1:8083' },
  });
  assert.equal(realCooldown.kind, 'proxy_circuit');
  assert.equal(realCooldown.until, proxyNow + 48_000);
  assert.equal(realCooldown.remainingSec, 48);
  assert.match(realCooldown.message, /还需约 48 秒/);
  assert.match(realCooldown.message, /恢复/);
  assert.doesNotMatch(realCooldown.message, /重置代理/);

  const atDeadline = computeProxyCooldown(
    { id: 1, fail_count: 5, last_used: Math.floor(proxyNow / 1000) },
    { proxy_cooldown_min: 1 },
    proxyNow + 60_000,
  );
  assert.equal(atDeadline.remainingSec, 0);
  assert.equal(atDeadline.inCooldown, false);
  const justBeforeDeadline = computeProxyCooldown(
    { id: 1, fail_count: 5, last_used: Math.floor(proxyNow / 1000) },
    { proxy_cooldown_min: 1 },
    proxyNow + 59_999,
  );
  assert.equal(justBeforeDeadline.remainingSec, 1);
  const belowThreshold = computeProxyCooldown(
    { id: 1, fail_count: 4, last_used: Math.floor(proxyNow / 1000) },
    { proxy_cooldown_min: 1 },
    proxyNow,
  );
  assert.equal(belowThreshold.inCooldown, false);
  assert.equal(belowThreshold.cooldownUntil, 0);
  assert.equal(belowThreshold.remainingSec, 0);

  const offlineRoot = join(testHome, 'proxy-offline');
  mkdirSync(offlineRoot, { recursive: true });
  writeAdminFixture(offlineRoot);
  const offlineFetch = async () => { throw new Error('offline'); };
  assert.equal(await queryLocalProxyStatus({}, { fetchImpl: offlineFetch, home: offlineRoot, now: proxyNow }), null);
  const offlineFailure = await classifyGatewayFailureLive({
    status: 502,
    now: proxyNow,
    error: 'proxy_unavailable: all configured proxies are disabled or in circuit-breaker cooldown',
  }, { fetchImpl: offlineFetch, home: offlineRoot, now: proxyNow, cfg: {} });
  assert.equal(offlineFailure.kind, 'proxy_circuit');
  assert.equal(offlineFailure.until, 0);
  assert.doesNotMatch(offlineFailure.message, /重置代理/);
  console.log('PASS proxy cooldown: live deadline, 48s copy, threshold boundary and unreachable fallback');

  const noisyOutput = '\x1b[31mred\x1b[0m\x00\x07\tkeep\nline\r';
  assert.equal(sanitizeToolOutputForProvider(noisyOutput, 'web'), 'red\tkeep\nline\r');
  const longOutput = 'a'.repeat(12000);
  const shortenedWebOutput = sanitizeToolOutputForProvider(longOutput, 'web');
  assert.ok(shortenedWebOutput.startsWith('a'.repeat(7900)));
  assert.ok(shortenedWebOutput.length <= 8000);
  assert.doesNotMatch(shortenedWebOutput, /触发上游空帧/);
  assert.ok(sanitizeToolOutputForProvider('1234567890', 'gemini-web/gemini-4-neon', 5).length <= 5);
  const studioOutput = `\x1b[31m${'s'.repeat(10500)}\x00`;
  assert.ok(sanitizeToolOutputForProvider(studioOutput, 'studio').length <= 8000);
  console.log('PASS provider tool-output sanitization: per-result ceiling and Web control-character sanitization');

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

  console.log('PASS repeated action classifier and existing host tool categories');

  const example = JSON.parse(readFileSync(new URL('../config/web_cascade_config.example.json', import.meta.url), 'utf8'));
  for (const [key, value] of Object.entries({
    timeoutMs: 180000, timeoutRetries: 0, plainTextTimeoutMs: 120000,
    admissionWaitMs: 50000, admissionPollMs: 500,
    maxToolRounds: 32, maxExternalInferences: 36, maxHistoryMessages: 24, maxHistoryChars: 36000,
    webMaxToolOutputChars: 8000, webMaxTotalToolOutputChars: 32000, webMaxPayloadBytes: 98304,
    webEmptyFrameCooldownMs: 60000, webMultiTurn: false, turnDeadlineMs: 1080000, finalizationReserveMs: 60000,
  })) assert.equal(example[key], value, key);
  assert.deepEqual(example.transientRetryDelaysMs, [8000, 20000]);

  const race = makeFixture('route-race');
  const original = cascadeState.readCascadeRoute(race.routePath);
  const routeLock = race.routePath + '.lock';
  mkdirSync(routeLock);
  assert.throws(() => cascadeState.writeCascadeRoute(race.routePath, original.revision, { search: false }), /lock timeout/);
  assert.equal(cascadeState.readCascadeRoute(race.routePath).revision, original.revision);
  const staleAt = new Date(Date.now() - 7000);
  const liveOwner = join(routeLock, `owner-${process.pid}-1234`);
  mkdirSync(liveOwner);
  utimesSync(routeLock, staleAt, staleAt);
  assert.throws(() => cascadeState.writeCascadeRoute(race.routePath, original.revision, { search: false }), /lock timeout/);
  rmdirSync(liveOwner);
  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  assert.equal(exited.status, 0);
  mkdirSync(join(routeLock, `owner-${exited.pid}-1234`));
  utimesSync(routeLock, staleAt, staleAt);
  const committed = cascadeState.writeCascadeRoute(race.routePath, original.revision, { search: false });
  assert.equal(existsSync(routeLock), false);
  const admissionPath = cascadeState.admissionPathFor(race.routePath);
  mkdirSync(admissionPath + '.lock');
  utimesSync(admissionPath + '.lock', staleAt, staleAt);
  const recovered = cascadeState.admitWeb(admissionPath, now);
  assert.equal(recovered.allowed, true);
  assert.equal(existsSync(admissionPath + '.lock'), false);
  assert.equal(committed.revision, original.revision + 1);
  assert.equal(cascadeState.writeCascadeRoute(race.routePath, original.revision, { mode: 'auto' }), null);
  assert.equal(cascadeState.readCascadeRoute(race.routePath).mode, 'locked');
  writeFileSync(race.routePath, '{"mode":"locked",');
  assert.throws(() => cascadeState.readCascadeRoute(race.routePath));
  assert.throws(() => cascadeState.writeCascadeRoute(race.routePath, committed.revision, { mode: 'auto' }));
  assert.equal(readFileSync(race.routePath, 'utf8'), '{"mode":"locked",');
  const invalid = runHookProcess(race, () => () => { throw new Error('unexpected network request'); }, 0);
  assert.equal(invalid.terminationBehavior, 'terminate');
  assert.match(invalid.injectSteps[0].errorMessage.userMessage, /路由|cascade-route/);
  assert.deepEqual(runHookProcess(race, () => () => { throw new Error('unexpected network request'); }, 0, '/native test'), {});
  console.log('PASS route: atomic revision, hot and live-owner lock kept, dead-owner and empty locks recovered, corrupt file blocks CLI');

  const repeatedTurn = makeFixture('duplicate-user-turn');
  repeatedTurn.transcriptPath = join(repeatedTurn.root, 'transcript.jsonl');
  const userRow = { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-22T00:00:00Z', content: 'same user request' };
  const writeTranscript = rows => writeFileSync(repeatedTurn.transcriptPath, rows.map(row => JSON.stringify(row)).join('\n'));
  const mockReply = () => async (_url, init) => new Response(JSON.stringify({ model: JSON.parse(init.body).model, choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }), { status: 200 });
  writeTranscript([userRow]);
  const firstTurn = runHookProcess(repeatedTurn, mockReply, 1, userRow.content);
  assert.equal(firstTurn.terminationBehavior, 'terminate');
  assert.deepEqual(runHookProcess(repeatedTurn, mockReply, 0, userRow.content), { injectSteps: [], terminationBehavior: 'terminate' });
  const terminalRow = { type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', step_index: 2, content: firstTurn.injectSteps[0].systemMessage.systemMessage };
  writeTranscript([userRow, terminalRow]);
  const guarded = runHookProcess(repeatedTurn, mockReply, 0, userRow.content);
  assert.match(guarded.injectSteps[0].errorMessage.userMessage, /重复/);
  const errorRow = { type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', step_index: 3, content: guarded.injectSteps[0].errorMessage.userMessage };
  writeTranscript([userRow, terminalRow, errorRow]);
  assert.deepEqual(runHookProcess(repeatedTurn, mockReply, 0, userRow.content), { injectSteps: [], terminationBehavior: 'terminate' });
  const nextUser = { ...userRow, step_index: 4, created_at: '2026-12-22T00:00:01Z' };
  writeTranscript([userRow, terminalRow, errorRow, nextUser]);
  assert.ok(runHookProcess(repeatedTurn, mockReply, 1, nextUser.content).injectSteps[0].systemMessage);
  console.log('PASS host duplicate turn suppressed before and after transcript reply; a new identical user message can continue');

  const clock = { now };
  const breaker = makeFixture('shared-breaker');
  let failures = 0;
  const fail = async () => {
    failures++;
    return response(502, { error: { message: 'upstream returned no content frame' } });
  };
  const ask = async (route = lockedRoute) => breaker.ask(fail, { now: () => clock.now }, route);
  assert.equal((await ask()).failure.kind, 'upstream_empty_frame');
  assert.equal(failures, 1);
  assert.equal((await breaker.ask(modelResponse(studioNeon), { now: () => clock.now }, studioRoute)).ok, true);
  assert.equal((await ask(toAuto)).ok, false);
  assert.equal(failures, 1);
  clock.now += 59_999;
  assert.equal((await ask()).ok, false);
  assert.equal(failures, 1);
  clock.now += 1;
  assert.equal((await ask()).ok, false);
  assert.equal(failures, 2);
  clock.now += 299_999;
  assert.equal((await ask(toAuto)).ok, false);
  assert.equal(failures, 2);
  clock.now += 1;
  assert.equal((await ask()).ok, false);
  assert.equal(failures, 3);
  clock.now += 899_999;
  assert.equal((await ask()).ok, false);
  assert.equal(failures, 3);
  clock.now += 1;
  assert.ok((await breaker.ask(modelResponse('gemini-web/gemini-4-neon'), { now: () => clock.now })).ok);
  console.log('PASS shared Web cooldown: 60s, 5m, 15m across strict and auto with zero replay');

  for (const [name, status, payload] of [
    ['empty-frame', 502, { error: { message: 'upstream returned no content frame' } }],
    ['cooldown', 429, { error: { type: 'rate_limit' } }],
  ]) {
    const fallbackFixture = makeFixture('auto-studio-' + name);
    writeStudioQuota(fallbackFixture.root, now);
    const requestedModels = [];
    let modelLookups = 0;
    const fallbackResult = await fallbackFixture.ask(async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/v1/models') {
        modelLookups++;
        return response(200, {
          data: [{ id: studioHelium }, { id: studioNeon }],
        });
      }
      assert.equal(pathname, '/v1/chat/completions');
      const { model } = JSON.parse(init.body);
      requestedModels.push(model);
      if (requestedModels.length > 2) assert.fail('attempted a second Studio candidate');
      return response(status, payload);
    }, { now: () => now }, toAuto);
    assert.equal(fallbackResult.ok, false, name);
    assert.deepEqual(requestedModels, ['gemini-web/gemini-4-neon', studioNeon], name);
    assert.equal(modelLookups, 1, name);
    assert.equal(fallbackResult.requestedProvider, 'studio', name);
    assert.equal(fallbackResult.requestedModel, 'gemini-4-neon-search', name);
  }

  const afterTool = makeFixture('auto-after-tool');
  const afterToolModels = [];
  let afterToolLookups = 0;
  const afterToolResult = await afterTool.ask(async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/v1/models') {
      afterToolLookups++;
      assert.fail('Studio lookup must not run after a tool');
    }
    assert.equal(pathname, '/v1/chat/completions');
    const { model } = JSON.parse(init.body);
    afterToolModels.push(model);
    if (afterToolModels.length === 1) {
      return toolReply(model, [toolCall('list-once', 'list_dir', { path: '.' })]);
    }
    if (afterToolModels.length === 2) {
      return response(502, { error: { message: 'upstream returned no content frame' } });
    }
    assert.fail('unexpected request after tool failure');
  }, { now: () => now }, toAuto);
  assert.equal(afterToolResult.ok, false);
  assert.equal(afterToolResult.executedTools.length, 1);
  assert.equal(afterToolLookups, 0);
  assert.deepEqual(afterToolModels, ['gemini-web/gemini-4-neon', 'gemini-web/gemini-4-neon']);

  for (const [name, status, message] of [
    ['auth', 401, 'unauthenticated'],
    ['security-challenge', 403, 'security challenge'],
  ]) {
    const accountFixture = makeFixture('account-' + name);
    writeStudioQuota(accountFixture.root, now);
    let accountCalls = 0;
    let accountLookups = 0;
    const blocked = await accountFixture.ask(async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/v1/models') {
        accountLookups++;
        assert.fail('account failure must not select Studio');
      }
      accountCalls++;
      return response(status, { error: { message } });
    }, { now: () => now }, toAuto);
    assert.equal(blocked.ok, false, name);
    assert.equal(blocked.failure.kind, name === 'auth' ? 'auth' : 'security_challenge', name);
    assert.equal(accountCalls, 1, name);
    assert.equal(accountLookups, 0, name);
    const accountState = JSON.parse(readFileSync(cascadeState.admissionPathFor(accountFixture.routePath), 'utf8'));
    assert.equal(accountState.account.reason, name === 'auth' ? 'auth' : 'security_challenge', name);
    assert.ok(accountState.account.until > now, name);
    const studioBlocked = await accountFixture.ask(async () => {
      assert.fail('manually locked Studio bypassed an account block');
    }, { now: () => now }, studioRoute);
    assert.equal(studioBlocked.ok, false, name);
    assert.equal(studioBlocked.failure.scope, 'account', name);
  }

  const webOnlyCooldown = makeFixture('web-only-cooldown');
  assert.equal((await webOnlyCooldown.ask(async () => response(502, {
    error: { message: 'upstream returned no content frame' },
  }), { now: () => now }, lockedRoute)).failure.kind, 'upstream_empty_frame');
  const webOnlyState = JSON.parse(readFileSync(cascadeState.admissionPathFor(webOnlyCooldown.routePath), 'utf8'));
  assert.equal(webOnlyState.providers.web.failures, 1);
  assert.equal(webOnlyState.providers.studio.failures, 0);
  assert.equal((await webOnlyCooldown.ask(
    modelResponse(studioNeon),
    { now: () => now },
    studioRoute,
  )).ok, true);

  const changingFallback = makeFixture('auto-route-change-before-studio');
  writeFileSync(changingFallback.routePath, JSON.stringify(toAuto));
  writeStudioQuota(changingFallback.root, now);
  const changingModels = [];
  const changedFallback = await changingFallback.ask(async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/v1/models') {
      assert.ok(cascadeState.writeCascadeRoute(changingFallback.routePath, 0, { search: false }));
      return response(200, { data: [{ id: studioNeon }, { id: studioHelium }] });
    }
    changingModels.push(JSON.parse(init.body).model);
    return response(502, { error: { message: 'upstream returned no content frame' } });
  }, { now: () => now, routePath: changingFallback.routePath }, toAuto);
  assert.equal(changedFallback.ok, false);
  assert.equal(changedFallback.routeChanged, undefined);
  assert.equal(changedFallback.failure.kind, 'upstream_empty_frame');
  assert.deepEqual(changingModels, ['gemini-web/gemini-4-neon', studioNeon]);
  console.log('PASS auto fallback: at most one Studio candidate, no fallback after tools, account isolation, in-flight snapshot survives route switch');

  const hold = makeFixture('per-channel-concurrency');
  let letFinish;
  let markSent;
  const sent = new Promise(resolve => { markSent = resolve; });
  const finishing = new Promise(resolve => { letFinish = resolve; });
  const active = hold.ask(async () => {
    markSent();
    await finishing;
    return reply('gemini-web/gemini-4-neon');
  });
  await sent;
  assert.equal((await hold.ask(modelResponse(studioNeon), { now: () => now }, studioRoute)).ok, true);
  assert.equal((await hold.ask(async () => assert.fail('second concurrent Web fetch'), {}, lockedRoute)).ok, false);
  assert.equal(cascadeState.admitWeb(
    cascadeState.admissionPathFor(hold.routePath), now + 5, { provider: 'web' },
  ).reason, 'inflight');
  letFinish();
  assert.equal((await active).ok, true);

  const studioHold = makeFixture('studio-concurrency-two');
  let finishFirstStudio;
  let finishSecondStudio;
  let markFirstStudio;
  let markSecondStudio;
  const firstStudioStarted = new Promise(resolve => { markFirstStudio = resolve; });
  const secondStudioStarted = new Promise(resolve => { markSecondStudio = resolve; });
  const firstStudioGate = new Promise(resolve => { finishFirstStudio = resolve; });
  const secondStudioGate = new Promise(resolve => { finishSecondStudio = resolve; });
  const firstStudio = studioHold.ask(async () => {
    markFirstStudio();
    await firstStudioGate;
    return reply(studioNeon);
  }, { now: () => now }, studioRoute);
  await firstStudioStarted;
  const secondStudio = studioHold.ask(async () => {
    markSecondStudio();
    await secondStudioGate;
    return reply(studioNeon);
  }, { now: () => now }, studioRoute);
  await secondStudioStarted;
  const thirdStudio = await studioHold.ask(async () => assert.fail('third concurrent Studio fetch'), {
    now: () => now,
  }, studioRoute);
  assert.equal(thirdStudio.ok, false);
  assert.equal(thirdStudio.failure.kind, 'inflight');
  finishFirstStudio();
  finishSecondStudio();
  assert.equal((await firstStudio).ok, true);
  assert.equal((await secondStudio).ok, true);

  const orphan = makeFixture('orphan-lease');
  const orphanPath = cascadeState.admissionPathFor(orphan.routePath);
  const orphanCode = `import { admitWeb } from ${JSON.stringify(new URL('../src/cascade_state.mjs', import.meta.url).href)}; console.log(JSON.stringify(admitWeb(${JSON.stringify(orphanPath)}, ${now}, { leaseMs: 540000 })));`;
  const orphanOwner = spawnSync(process.execPath, ['--input-type=module', '-e', orphanCode], { encoding: 'utf8', timeout: 5000 });
  assert.equal(orphanOwner.status, 0, orphanOwner.stderr);
  const orphanAdmission = JSON.parse(orphanOwner.stdout);
  assert.equal(orphanAdmission.allowed, true);
  const recoveredWeb = cascadeState.admitWeb(orphanPath, now + 1000, { provider: 'web' });
  assert.equal(recoveredWeb.allowed, true);
  const firstStudioLease = cascadeState.admitWeb(orphanPath, now + 1001, { provider: 'studio' });
  const secondStudioLease = cascadeState.admitWeb(orphanPath, now + 1002, { provider: 'studio' });
  assert.equal(firstStudioLease.allowed, true);
  assert.equal(secondStudioLease.allowed, true);
  assert.equal(cascadeState.admitWeb(orphanPath, now + 1003, { provider: 'studio' }).reason, 'inflight');
  assert.equal(cascadeState.admitWeb(orphanPath, now + 1004, { provider: 'web' }).reason, 'inflight');
  const staleSettle = cascadeState.settleWeb(orphanPath, orphanAdmission, 'release', now + 1005);
  assert.equal(staleSettle.leases.length, 3);
  const afterFirstStudio = cascadeState.settleWeb(orphanPath, firstStudioLease, 'release', now + 1006);
  assert.equal(afterFirstStudio.leases.length, 2);
  const replacementStudio = cascadeState.admitWeb(orphanPath, now + 1007, { provider: 'studio' });
  assert.equal(replacementStudio.allowed, true);
  cascadeState.settleWeb(orphanPath, secondStudioLease, 'release', now + 1008);
  cascadeState.settleWeb(orphanPath, replacementStudio, 'release', now + 1009);
  const finalOrphanState = cascadeState.settleWeb(orphanPath, recoveredWeb, 'release', now + 1010);
  assert.equal(finalOrphanState.lease, null);
  assert.deepEqual(finalOrphanState.leases, []);
  assert.equal(finalOrphanState.requests.length, 5);
  console.log('PASS orphaned request: dead owner recovered immediately, Web 1/Studio 2 slots and rate history retained');

  const statusRace = makeFixture('probe-revision-race');
  const originalRoute = cascadeState.readCascadeRoute(statusRace.routePath);
  const resultDuringTelemetry = await statusRace.ask(async () => {
    const status = { ...cascadeState.IDLE_PROBE, status: 'probing', at: now };
    const updated = cascadeState.writeCascadeRoute(statusRace.routePath, originalRoute.revision, { probe: status }, now, originalRoute.probe);
    assert.equal(updated.revision, originalRoute.revision);
    assert.equal(cascadeState.writeCascadeRoute(statusRace.routePath, originalRoute.revision, { probe: cascadeState.IDLE_PROBE }, now, originalRoute.probe), null);
    return reply('gemini-web/gemini-4-neon');
  }, { routePath: statusRace.routePath });
  assert.equal(resultDuringTelemetry.ok, true);
  const selected = cascadeState.writeCascadeRoute(statusRace.routePath, originalRoute.revision, { mode: 'native', provider: 'native', model: '', probe: cascadeState.IDLE_PROBE });
  assert.equal(selected.revision, originalRoute.revision + 1);
  assert.deepEqual(runHookProcess(statusRace, () => () => { throw new Error('unexpected network request'); }, 0), {});
  console.log('PASS probe updates preserve route revision, stale probe write rejected, native selection and direct handoff work');

  const rates = makeFixture('rates');
  assert.equal(cascadeState.RATE_HOUR_LIMIT, 180);
  for (let i = 0; i < cascadeState.RATE_HOUR_LIMIT; i++) {
    const at = now + Math.floor(i / 6) * 62_000;
    const studio = i % 2 === 1;
    const rateResult = await rates.ask(modelResponse(studio ? studioNeon : 'gemini-web/gemini-4-neon'),
      { now: () => at }, studio ? studioRoute : lockedRoute);
    assert.equal(rateResult.ok, true, `request ${i + 1}: ${rateResult.error || ''}`);
    if (i === 5 || i === cascadeState.RATE_HOUR_LIMIT - 1) {
      assert.equal((await rates.ask(async () => assert.fail('budget fetch'), { now: () => at + 1 }, studioRoute)).ok, false);
    }
  }
  assert.equal((await rates.ask(async () => assert.fail('hour budget fetch'), { now: () => now + 61_000 * 30 })).ok, false);
  console.log('PASS admission: one concurrent request, 6 RPM and 180 RPH');

  const studioCooldown = makeFixture('studio-cooldown');
  assert.equal((await studioCooldown.ask(async () => response(429, { error: 'quota exhausted' }),
    { now: () => now }, studioRoute)).ok, false);
  assert.equal((await studioCooldown.ask(modelResponse('gemini-web/gemini-4-neon'), { now: () => now })).ok, true);
  assert.equal((await studioCooldown.ask(async () => assert.fail('Studio cooldown lost'),
    { now: () => now }, studioRoute)).ok, false);
  for (const [name, reason] of [['web', 'upstream_empty_frame'], ['account', 'auth']]) {
    const legacyFile = cascadeState.admissionPathFor(makeFixture('legacy-scope-' + name).routePath);
    writeFileSync(legacyFile, JSON.stringify({
      version: 1, failures: 1, until: now + 60000, reason, lease: null, requests: [],
    }));
    assert.equal(cascadeState.admitWeb(legacyFile, now, { provider: 'studio' }).allowed, name === 'web');
  }
  const legacyV2 = makeFixture('legacy-v2-lease');
  const legacyV2Path = cascadeState.admissionPathFor(legacyV2.routePath);
  writeFileSync(legacyV2Path, JSON.stringify({
    version: 2,
    account: { failures: 0, until: 0, reason: '' },
    providers: { web: { failures: 0, until: 0, reason: '' }, studio: { failures: 0, until: 0, reason: '' } },
    lease: { id: 'legacy-web', provider: 'web', until: now + 60000 },
    requests: [],
  }));
  const migratedStudio = cascadeState.admitWeb(legacyV2Path, now, { provider: 'studio' });
  assert.equal(migratedStudio.allowed, true);
  assert.equal(cascadeState.admitWeb(legacyV2Path, now + 1, { provider: 'web' }).reason, 'inflight');
  cascadeState.settleWeb(legacyV2Path, migratedStudio, 'release', now + 2);
  assert.equal(cascadeState.admitWeb(legacyV2Path, now + 60001, { provider: 'web' }).allowed, true);
  console.log('PASS provider isolation and version 1/2 admission-state migration');

  const legacy = makeFixture('legacy-cooldown');
  writeFileSync(join(legacy.stateDir, 'cascade-web.until'), String(now + 60000));
  assert.equal((await legacy.ask(async () => assert.fail('active legacy cooldown bypassed'), { now: () => now })).ok, false);
  assert.equal((await probeLockedRoute({
    configRoot: legacy.configRoot, routePath: legacy.routePath, expectedRevision: 0,
    now: () => now, home: legacy.root, fetchImpl: async () => assert.fail('legacy probe bypassed cooldown'),
  })).status, 'cooldown');

  for (const [name, status, error] of [
    ['rph', 429, 'ip_slot_full: rph limit reached'],
    ['quota', 429, 'quota exhausted'],
    ['auth', 401, 'unauthenticated'],
    ['challenge', 403, 'security challenge'],
    ['eof', 502, 'StreamGenerate: EOF'],
  ]) {
    const fixture = makeFixture(name);
    let calls = 0;
    assert.equal((await fixture.ask(async () => {
      calls++;
      return response(status, { error: { message: error } });
    }, { timeoutRetries: 5 }, toAuto)).ok, false, name);
    assert.equal(calls, 1, name);
    assert.equal((await fixture.ask(async () => assert.fail('protection bypass'))).ok, false, name);
    if (name === 'auth' || name === 'challenge') {
      assert.equal((await fixture.ask(async () => assert.fail('shared account protection bypass'), {}, studioRoute)).failure.scope, 'account');
    }
  }
  console.log('PASS rejection: RPH, quota, auth, challenge and EOF hold the shared gate');

  const probeFixture = makeFixture('probe');
  const probeOptions = {
    configRoot: probeFixture.configRoot, routePath: probeFixture.routePath, expectedRevision: 0,
    now: () => now, home: probeFixture.root,
  };
  assert.equal((await probeLockedRoute({ ...probeOptions, expectedRevision: 100, fetchImpl: async () => assert.fail('stale probe fetch') })).status, 'error');
  let startedProbe;
  const startedProbePromise = new Promise(resolve => { startedProbe = resolve; });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = probeLockedRoute({
      ...probeOptions,
      fetchImpl: async (_url, init) => {
        assert.equal(init.method, 'POST');
        assert.equal(JSON.parse(init.body).tools, undefined);
        startedProbe();
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      },
    });
    await Promise.race([startedProbePromise, pending.then(() => assert.fail('probe stopped before mock fetch'))]);
    let finished = false;
    pending.then(() => { finished = true; });
    mock.timers.tick(29_999);
    await Promise.resolve();
    assert.equal(finished, false);
    mock.timers.tick(1);
    assert.equal((await pending).status, 'unknown');
  } finally {
    mock.timers.reset();
  }
  const blockedProbe = await probeLockedRoute({ ...probeOptions, fetchImpl: async () => assert.fail('cooldown probe fetch') });
  assert.equal(blockedProbe.status, 'cooldown');
  console.log('PASS manual probe: revision, no tools, 30-second abort marked unknown and cooldown respected');

  const dockRoot = join(testHome, 'dock');
  let probes = 0;
  let finishProbe;
  let probeStarted;
  const pendingDockProbe = new Promise(resolve => { probeStarted = resolve; });
  const dock = loadDockRuntime(dockRoot, async () => assert.fail('dock attempted direct request'), clock, async opts => {
    probes++;
    assert.equal(cascadeState.readCascadeRoute(opts.routePath).revision, opts.expectedRevision);
    probeStarted();
    return new Promise(resolve => { finishProbe = resolve; });
  });
  const tick = () => {};
  const chosen = await dock.selectModel('studio', 'gemini-4-neon', tick, 0);
  assert.equal(chosen.ok, true);
  const toggled = await dock.toggleSearch(tick, chosen.route.revision);
  assert.equal(toggled.ok, true);
  assert.equal(probes, 0);
  const firstProbe = dock.forceProbe(tick, toggled.route.revision);
  await pendingDockProbe;
  assert.equal((await dock.forceProbe(tick)).ok, false);
  const intervening = await dock.selectModel('web', 'gemini-4-hydrogen', tick);
  assert.equal(intervening.ok, true);
  finishProbe({ status: 'ok', until: 0, message: 'mock success' });
  assert.equal((await firstProbe).ok, false);
  const dockRoute = await dock.readRoute();
  assert.equal(dockRoute.model, 'gemini-4-hydrogen');
  assert.equal(dockRoute.probe.status, 'idle');
  assert.equal(probes, 1);
  const dockSource = readFileSync(new URL('../patches/dock-source.js', import.meta.url), 'utf8');
  assert.doesNotMatch(dockSource, /\?\?\?|\uFFFD/);
  writeStudioQuota(dockRoot, now);
  assert.ok(cascadeState.writeCascadeRoute(join(dockRoot, '.gemini', 'config', 'scripts', 'cascade-route.json'), dockRoute.revision, {
    probe: {
      status: 'unknown',
      modelId: 'ai-studio/gemini-4-hydrogen',
      message: '',
      at: now,
      until: 0,
    },
  }, now));
  const dockSnapshot = await dock.snapshot('dock-unknown');
  const unknownStudio = dockSnapshot.studio.models.find(model => model.id === 'gemini-4-hydrogen');
  assert.ok(unknownStudio);
  assert.equal(unknownStudio.state, '结果未知');
  const markup = readFileSync(new URL('../patches/dock-markup.js', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../patches/dock-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(markup + ui, /reset-proxy|cascadeResetProxy/);
  console.log('PASS dock: local-only selections, explicit probe, concurrent probe blocked, stale result discarded');
  await runBeautifyFeatureTests();

  assert.equal(cascadeState.MAX_ROUTE_SESSIONS, 200);
  assert.equal(hook.extractSessionId({ conversationId: 'conv-primary' }), 'conv-primary');
  assert.equal(hook.extractSessionId({ conversation_id: 'conv-snake' }), 'conv-snake');
  assert.equal(hook.extractSessionId({ trajectory_id: 'traj-hook' }), 'traj-hook');
  assert.equal(hook.extractSessionId({ cascade_id: 'cascade-hook' }), 'cascade-hook');
  assert.equal(hook.extractSessionId({ context: { conversation_id: 'conv-context' } }), 'conv-context');

  const sessionFixture = makeFixture('session-routing');
  const initialA = cascadeState.prepareSessionRoute(sessionFixture.routePath, 'conv-A', now);
  assert.equal(initialA.session.bound, true);
  assert.equal(initialA.session.source, 'session');
  assert.equal(initialA.provider, 'web');
  assert.equal(initialA.model, 'gemini-4-neon');
  let sessionFile = cascadeState.readCascadeRoute(sessionFixture.routePath);
  assert.equal(sessionFile.sessions['conv-A'].updatedAt, now);

  const studioDefault = cascadeState.writeDefaultRoute(sessionFixture.routePath, sessionFile.revision, {
    mode: 'locked', provider: 'studio', model: 'gemini-4-hydrogen', search: true,
  }, now + 1000);
  assert.ok(studioDefault);
  assert.equal(studioDefault.revision, sessionFile.revision + 1);
  assert.equal(studioDefault.default.provider, 'studio');
  const storedDefault = JSON.parse(readFileSync(sessionFixture.routePath, 'utf8'));
  assert.equal(storedDefault.mode, 'locked');
  assert.equal(storedDefault.provider, 'studio');
  assert.equal(storedDefault.model, 'gemini-4-hydrogen');
  assert.equal(storedDefault.default.provider, 'studio');
  assert.equal(cascadeState.resolveSessionRoute(studioDefault, 'conv-A').spec.provider, 'web');
  assert.equal(cascadeState.resolveSessionRoute(studioDefault, 'conv-A').spec.model, 'gemini-4-neon');
  const freshC = cascadeState.resolveSessionRoute(studioDefault, 'conv-C');
  assert.equal(freshC.bound, false);
  assert.equal(freshC.source, 'default');
  assert.equal(freshC.spec.provider, 'studio');
  assert.equal(freshC.spec.model, 'gemini-4-hydrogen');

  const bNative = cascadeState.writeSessionRoute(sessionFixture.routePath, studioDefault.revision, 'conv-B', {
    mode: 'native', provider: 'native', model: '',
  }, now + 2000);
  assert.ok(bNative);
  assert.equal(cascadeState.resolveSessionRoute(bNative, 'conv-B').spec.mode, 'native');
  assert.equal(cascadeState.resolveSessionRoute(bNative, 'conv-C').spec.provider, 'studio');
  assert.equal(cascadeState.resolveSessionRoute(bNative, 'conv-A').spec.provider, 'web');
  const storedNativeSession = JSON.parse(readFileSync(sessionFixture.routePath, 'utf8'));
  assert.equal(storedNativeSession.mode, 'locked');
  assert.equal(storedNativeSession.provider, 'studio');
  assert.equal(storedNativeSession.model, 'gemini-4-hydrogen');
  assert.equal(storedNativeSession.sessions['conv-B'].mode, 'native');

  const viewA = cascadeState.routeViewForSession(cascadeState.readCascadeRoute(sessionFixture.routePath), 'conv-A');
  let markA;
  let releaseA;
  const aStarted = new Promise(resolve => { markA = resolve; });
  const aGate = new Promise(resolve => { releaseA = resolve; });
  let abortedA = false;
  const aInFlight = sessionFixture.ask(async (_url, init) => {
    init.signal.addEventListener('abort', () => { abortedA = true; }, { once: true });
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gemini-web/gemini-4-neon');
    markA();
    await aGate;
    return reply('gemini-web/gemini-4-neon');
  }, { routePath: sessionFixture.routePath }, viewA);
  await aStarted;
  const beforeB = cascadeState.readCascadeRoute(sessionFixture.routePath);
  const bStudio = cascadeState.writeSessionRoute(sessionFixture.routePath, beforeB.revision, 'conv-B', {
    mode: 'locked', provider: 'studio', model: 'gemini-4-neon',
  }, now + 3000);
  assert.ok(bStudio);
  releaseA();
  const aDone = await aInFlight;
  assert.equal(aDone.ok, true);
  assert.equal(abortedA, false);
  assert.equal(aDone.modelId, 'gemini-web/gemini-4-neon');
  const afterRace = cascadeState.readCascadeRoute(sessionFixture.routePath);
  assert.equal(cascadeState.resolveSessionRoute(afterRace, 'conv-A').spec.provider, 'web');
  assert.equal(cascadeState.resolveSessionRoute(afterRace, 'conv-B').spec.provider, 'studio');
  assert.equal(cascadeState.resolveSessionRoute(afterRace, 'conv-C').spec.provider, 'studio');
  assert.equal(cascadeState.resolveSessionRoute(afterRace, 'conv-C').spec.model, 'gemini-4-hydrogen');
  const storedAfterRace = JSON.parse(readFileSync(sessionFixture.routePath, 'utf8'));
  assert.equal(storedAfterRace.provider, 'studio');
  assert.equal(storedAfterRace.model, 'gemini-4-hydrogen');
  assert.equal(storedAfterRace.sessions['conv-A'].provider, 'web');
  assert.equal(storedAfterRace.sessions['conv-B'].provider, 'studio');
  console.log('PASS multi-session isolation: A keeps Web in flight, B switches to Studio, new C inherits default');

  const hookSession = makeFixture('hook-session-routing');
  const modelLog = join(hookSession.root, 'models.log');
  const hookRun = (conversationId, text) => runHookProcess(hookSession, recordingGateway, 1, text, {
    conversationId,
    env: { TEST_MODEL_LOG: modelLog },
  });
  assert.equal(hookRun('conv-hook-a', '第一条').terminationBehavior, 'terminate');
  let hookRoute = JSON.parse(readFileSync(hookSession.routePath, 'utf8'));
  assert.equal(hookRoute.version, 2);
  assert.equal(hookRoute.provider, 'web');
  assert.equal(hookRoute.model, 'gemini-4-neon');
  assert.equal(hookRoute.default.provider, 'web');
  assert.equal(hookRoute.sessions['conv-hook-a'].provider, 'web');
  assert.equal(hookRoute.sessions['conv-hook-a'].model, 'gemini-4-neon');
  const changedDefault = cascadeState.writeDefaultRoute(hookSession.routePath, hookRoute.revision, {
    mode: 'locked', provider: 'studio', model: 'gemini-4-hydrogen', search: true,
  }, now + 1000);
  assert.equal(changedDefault.default.model, 'gemini-4-hydrogen');
  assert.equal(hookRun('conv-hook-a', '第二条').terminationBehavior, 'terminate');
  assert.equal(hookRun('conv-hook-c', '新会话').terminationBehavior, 'terminate');
  assert.deepEqual(readFileSync(modelLog, 'utf8').trim().split(/\r?\n/), [
    'gemini-web/gemini-4-neon',
    'gemini-web/gemini-4-neon',
    'ai-studio/gemini-4-hydrogen-search',
  ]);
  hookRoute = JSON.parse(readFileSync(hookSession.routePath, 'utf8'));
  assert.equal(hookRoute.sessions['conv-hook-c'].model, 'gemini-4-hydrogen');
  assert.equal(hookRoute.sessions['conv-hook-a'].model, 'gemini-4-neon');
  const switchedA = cascadeState.writeSessionRoute(hookSession.routePath, hookRoute.revision, 'conv-hook-a', {
    mode: 'locked', provider: 'studio', model: 'gemini-4-neon',
  }, now + 2000);
  assert.ok(switchedA);
  assert.equal(hookRun('conv-hook-a', '第三条').terminationBehavior, 'terminate');
  assert.equal(readFileSync(modelLog, 'utf8').trim().split(/\r?\n/).at(-1), 'ai-studio/gemini-4-neon-search');
  console.log('PASS hook session binding: inherit on first dispatch, default switch leaves old sessions, session switch applies next message');

  const tempFixture = makeFixture('temp-prefix-routing');
  const tempBefore = readFileSync(tempFixture.routePath, 'utf8');
  const tempLog = join(tempFixture.root, 'temp-models.log');
  const nativeTemp = runHookProcess(tempFixture, () => () => {
    throw new Error('native temporary prefix must not call the gateway');
  }, 0, '/native 你好', { conversationId: 'conv-temp' });
  assert.deepEqual(nativeTemp, {});
  assert.equal(readFileSync(tempFixture.routePath, 'utf8'), tempBefore);
  assert.equal(runHookProcess(tempFixture, recordingGateway, 1, '/web 你好', {
    conversationId: 'conv-temp', env: { TEST_MODEL_LOG: tempLog },
  }).terminationBehavior, 'terminate');
  assert.equal(readFileSync(tempFixture.routePath, 'utf8'), tempBefore);
  assert.equal(runHookProcess(tempFixture, recordingGateway, 1, '/studio gemini-4-hydrogen 你好', {
    conversationId: 'conv-temp', env: { TEST_MODEL_LOG: tempLog },
  }).terminationBehavior, 'terminate');
  assert.equal(readFileSync(tempFixture.routePath, 'utf8'), tempBefore);
  assert.deepEqual(readFileSync(tempLog, 'utf8').trim().split(/\r?\n/), [
    'gemini-web/gemini-4-neon',
    'ai-studio/gemini-4-hydrogen-search',
  ]);
  assert.equal(runHookProcess(tempFixture, recordingGateway, 1, '普通消息', {
    conversationId: 'conv-temp', env: { TEST_MODEL_LOG: tempLog },
  }).terminationBehavior, 'terminate');
  const tempAfter = JSON.parse(readFileSync(tempFixture.routePath, 'utf8'));
  assert.equal(tempAfter.default.provider, 'web');
  assert.equal(tempAfter.default.model, 'gemini-4-neon');
  assert.equal(tempAfter.sessions['conv-temp'].provider, 'web');
  assert.equal(tempAfter.sessions['conv-temp'].model, 'gemini-4-neon');
  assert.deepEqual(readFileSync(tempLog, 'utf8').trim().split(/\r?\n/), [
    'gemini-web/gemini-4-neon',
    'ai-studio/gemini-4-hydrogen-search',
    'gemini-web/gemini-4-neon',
  ]);
  console.log('PASS /native, /web and /studio temporary prefixes do not pollute session binding or default');

  for (const [name, model, expected, headers] of [
    ['qualified', 'gemini-web/gemini-4-neon', 'verified'],
    ['bare', 'gemini-4-neon', 'verified', { 'x-magpie-provider': 'gemini-web' }],
    ['wrong', 'gemini-web/gemini-4-hydrogen', 'mismatch'],
    ['wrong-provider', 'ai-studio/gemini-4-neon', 'mismatch'],
    ['missing', undefined, 'unknown'],
  ]) {
    const f = makeFixture('identity-' + name);
    const observed = await f.ask(modelResponse(model, headers));
    assert.equal(observed.verificationStatus, expected, name);
    assert.equal(observed.requestedProvider, 'web', name);
    assert.equal(observed.ok, expected === 'verified', name);
    if (expected === 'unknown') assert.ok(!observed.reportedModel, name);
  }
  const twinReport = modelResponse('gemini-web/gemini-4-neon-thinking');
  assert.equal((await makeFixture('unregistered-twin').ask(twinReport)).verificationStatus, 'mismatch');
  assert.equal((await makeFixture('registered-twin').ask(twinReport, {
    thinkingTwins: { 'gemini-web/gemini-4-neon': 'gemini-web/gemini-4-neon-thinking' },
  })).verificationStatus, 'verified');
  assert.equal((await makeFixture('cross-provider-alias').ask(twinReport, {
    thinkingTwins: { 'ai-studio/gemini-4-neon': 'ai-studio/gemini-4-neon-thinking' },
  })).verificationStatus, 'mismatch');
  const conflict = makeFixture('conflicting-identity');
  const contradictory = await conflict.ask(modelResponse('gemini-web/gemini-4-hydrogen', {
    'x-magpie-model': 'gemini-web/gemini-4-neon',
  }));
  assert.equal(contradictory.verificationStatus, 'mismatch');
  const missing = makeFixture('unknown-no-tool');
  const missingIdentity = await missing.ask(async () => toolReply(undefined, [toolCall('bad', 'write_file', { path: 'bad.txt', content: 'bad' })]));
  assert.equal(missingIdentity.ok, false);
  assert.equal(existsSync(join(missing.root, 'bad.txt')), false);
  console.log('PASS model evidence: qualified/bare match, wrong provider/model, missing identity blocks tools');

  const refused = makeFixture('refused-tool');
  const refusedTool = await refused.ask(async () => response(200, {
    model: 'gemini-web/gemini-4-neon',
    choices: [{
      finish_reason: 'content_filter',
      message: { refusal: 'blocked', tool_calls: [toolCall('blocked', 'write_file', { path: 'refused.txt', content: 'bad' })] },
    }],
  }));
  assert.equal(refusedTool.ok, false);
  assert.equal(existsSync(join(refused.root, 'refused.txt')), false);

  const changedRoute = makeFixture('changed-during-request');
  let changedRouteCalls = 0;
  const afterChange = await changedRoute.ask(async () => {
    changedRouteCalls++;
    if (changedRouteCalls === 1) {
      assert.ok(cascadeState.writeCascadeRoute(changedRoute.routePath, 0, { model: 'gemini-4-hydrogen' }));
      return toolReply('gemini-web/gemini-4-neon', [toolCall('old-model-write', 'write_file', { path: 'kept.txt', content: 'in-flight' })]);
    }
    return reply('gemini-web/gemini-4-neon');
  }, { routePath: changedRoute.routePath });
  assert.equal(afterChange.ok, true);
  assert.equal(afterChange.modelId, 'gemini-web/gemini-4-neon');
  assert.equal(afterChange.executedTools.length, 1);
  assert.equal(readFileSync(join(changedRoute.root, 'kept.txt'), 'utf8'), 'in-flight');

  const noCancel = makeFixture('keep-in-flight-on-switch');
  let markNetworkStarted;
  const networkStarted = new Promise(resolve => { markNetworkStarted = resolve; });
  let releaseNetwork;
  const networkGate = new Promise(resolve => { releaseNetwork = resolve; });
  let aborted = false;
  const oldRequest = noCancel.ask((_url, init) => {
    init.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    markNetworkStarted();
    return networkGate.then(() => reply('gemini-web/gemini-4-neon'));
  }, { routePath: noCancel.routePath });
  await networkStarted;
  const switched = cascadeState.writeCascadeRoute(noCancel.routePath, 0, { provider: 'studio' });
  releaseNetwork();
  const completed = await oldRequest;
  assert.equal(completed.ok, true);
  assert.equal(aborted, false);
  assert.equal(completed.modelId, 'gemini-web/gemini-4-neon');
  assert.equal((await noCancel.ask(modelResponse(studioNeon), { routePath: noCancel.routePath }, switched)).ok, true);
  console.log('PASS in-flight route switch keeps the running request intact; the next dispatch takes the new route');

  const recovery = makeFixture('recoverable-tool-errors');
  let recoveryCalls = 0;
  const recoveredTurn = await recovery.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    recoveryCalls++;
    if (recoveryCalls === 1) return toolReply(body.model, [toolCall('write-once','write_file',{path:'checkpoint.txt',content:'kept'})]);
    if (recoveryCalls === 2) return toolReply(body.model, [toolCall('read-error','run_command',{command:"Get-ChildItem -LiteralPath '__does_not_exist__' -ErrorAction Stop"})]);
    if (recoveryCalls === 3) {
      assert.match(body.messages.at(-1).content, /Exit 1/);
      return toolReply(body.model, [toolCall('command-error','run_command',{command:'exit 7'})]);
    }
    if (recoveryCalls === 4) {
      assert.match(body.messages.at(-1).content, /Exit 7/);
      assert.match(body.messages.at(-1).content, /禁止盲目重放/);
      return toolReply(body.model, [toolCall('verify','read_file',{path:'checkpoint.txt'})]);
    }
    assert.equal(recoveryCalls, 5);
    assert.match(body.messages.at(-1).content, /kept/);
    return reply(body.model);
  });
  assert.equal(recoveredTurn.ok, true);
  assert.equal(recoveryCalls, 5);
  assert.equal(readFileSync(join(recovery.root,'checkpoint.txt'),'utf8'),'kept');
  console.log('PASS long turn continues through ordinary failed read/command, retains write checkpoint, and returns final response');

  const queued = makeFixture('local-rate-wait');
  const queuedAdmission = cascadeState.admissionPathFor(queued.routePath);
  for (let n = 0; n < 5; n++) {
    const stamp = now - 59000 + n;
    const admitted = cascadeState.admitWeb(queuedAdmission, stamp);
    assert.ok(admitted.allowed);
    cascadeState.settleWeb(queuedAdmission, admitted, 'release', stamp);
  }
  let queuedNow = now;
  let sentPosts = 0;
  const queuedResult = await queued.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    sentPosts++;
    if (sentPosts === 1) return toolReply(body.model, [toolCall('list-next','list_dir',{path:'.'})]);
    assert.ok(queuedNow >= now + 1000);
    return reply(body.model);
  }, { now: () => queuedNow, waitForSharedAdmission: true, waitForAdmission: async ms => { queuedNow += ms; } });
  assert.equal(queuedResult.ok, true);
  assert.equal(sentPosts, 2);
  console.log('PASS rate-window wait resumes same multi-tool turn, only two real POST attempts');

  const inflightQueue = makeFixture('admission-inflight-queue');
  let releaseInflightWeb;
  let markInflightWeb;
  const inflightWebStarted = new Promise(resolve => { markInflightWeb = resolve; });
  const inflightWebGate = new Promise(resolve => { releaseInflightWeb = resolve; });
  const inflightFirst = inflightQueue.ask(async () => {
    markInflightWeb();
    await inflightWebGate;
    return reply('gemini-web/gemini-4-neon');
  }, { now: () => now });
  await inflightWebStarted;
  let queueClock = now;
  let queuePolls = 0;
  const queuedBehindInflight = await inflightQueue.ask(modelResponse('gemini-web/gemini-4-neon'), {
    now: () => queueClock,
    waitForSharedAdmission: true,
    admissionWaitMs: 5000,
    admissionPollMs: 25,
    waitForAdmission: async ms => {
      queueClock += ms;
      queuePolls++;
      if (queuePolls === 2) releaseInflightWeb();
      if (queuePolls >= 2) await inflightFirst;
    },
  });
  assert.equal(queuedBehindInflight.ok, true);
  assert.equal((await inflightFirst).ok, true);
  assert.ok(queuePolls >= 2);

  const inflightTimeout = makeFixture('admission-inflight-timeout');
  let releaseTimedWeb;
  let markTimedWeb;
  const timedWebStarted = new Promise(resolve => { markTimedWeb = resolve; });
  const timedWebGate = new Promise(resolve => { releaseTimedWeb = resolve; });
  const timedFirst = inflightTimeout.ask(async () => {
    markTimedWeb();
    await timedWebGate;
    return reply('gemini-web/gemini-4-neon');
  }, { now: () => now });
  await timedWebStarted;
  let timeoutClock = now;
  const timedQueue = await inflightTimeout.ask(async () => assert.fail('timed-out queue must not fetch'), {
    now: () => timeoutClock,
    waitForSharedAdmission: true,
    admissionWaitMs: 100,
    admissionPollMs: 25,
    waitForAdmission: async ms => { timeoutClock += ms; },
  });
  assert.equal(timedQueue.ok, false);
  assert.equal(timedQueue.failure.kind, 'inflight');
  assert.match(timedQueue.error, /并发槽位已满/);
  releaseTimedWeb();
  assert.equal((await timedFirst).ok, true);

  const queueRouteKeep = makeFixture('admission-route-keep');
  let releaseRouteWeb;
  let markRouteWeb;
  const routeWebStarted = new Promise(resolve => { markRouteWeb = resolve; });
  const routeWebGate = new Promise(resolve => { releaseRouteWeb = resolve; });
  const routeWeb = queueRouteKeep.ask(async () => {
    markRouteWeb();
    await routeWebGate;
    return reply('gemini-web/gemini-4-neon');
  }, { now: () => now });
  await routeWebStarted;
  let routeQueueClock = now;
  let routeChangedOnce = false;
  let queuedFetch = 0;
  const keptQueue = await queueRouteKeep.ask(async () => {
    queuedFetch++;
    return reply('gemini-web/gemini-4-neon');
  }, {
    now: () => routeQueueClock,
    routePath: queueRouteKeep.routePath,
    waitForSharedAdmission: true,
    admissionWaitMs: 5000,
    admissionPollMs: 25,
    waitForAdmission: async ms => {
      routeQueueClock += ms;
      if (!routeChangedOnce) {
        routeChangedOnce = true;
        assert.ok(cascadeState.writeCascadeRoute(queueRouteKeep.routePath, 0, { search: false }));
        releaseRouteWeb();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    },
  });
  assert.equal(keptQueue.ok, true);
  assert.equal(queuedFetch, 1);
  releaseRouteWeb();
  assert.equal((await routeWeb).ok, true);
  console.log('PASS local inflight queue: polls until slot release, times out cleanly and survives route revision change');

  const nativeNoLock = makeFixture('native-no-admission');
  writeFileSync(nativeNoLock.routePath, JSON.stringify({
    mode: 'native', provider: 'native', model: '', search: true, revision: 0,
  }));
  assert.deepEqual(runHookProcess(nativeNoLock, () => () => {
    throw new Error('native route must not call fetch');
  }, 0), {});
  assert.equal(existsSync(cascadeState.admissionPathFor(nativeNoLock.routePath)), false);
  console.log('PASS native passthrough does not create or consume an external admission lease');

  const retryFixture = makeFixture('transient-retry-after-tool');
  const retryDelays = [];
  let retryCalls = 0;
  const retryResult = await retryFixture.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    retryCalls++;
    if (retryCalls === 1) return toolReply(body.model, [toolCall('write-once', 'write_file', {
      path: 'retry-once.txt', content: 'once',
    })]);
    if (retryCalls === 2) return response(502, { error: { message: 'upstream returned no content frame' } });
    if (retryCalls === 3) return response(503, { error: { message: 'gateway overloaded' } });
    assert.equal(retryCalls, 4);
    const toolResult = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'write-once');
    assert.ok(toolResult);
    assert.match(toolResult.content, /OK: wrote/);
    return reply(body.model);
  }, {
    now: () => now,
    transientRetryDelaysMs: [8000, 20000],
    sleep: async ms => { retryDelays.push(ms); },
  });
  assert.equal(retryResult.ok, true);
  assert.equal(retryCalls, 4);
  assert.equal(retryResult.executedTools.length, 1);
  assert.deepEqual(retryDelays, [8000, 20000]);
  assert.equal(readFileSync(join(retryFixture.root, 'retry-once.txt'), 'utf8'), 'once');

  const retryExhausted = makeFixture('transient-retry-exhausted');
  const exhaustedDelays = [];
  let exhaustedCalls = 0;
  const exhausted = await retryExhausted.ask(async () => {
    exhaustedCalls++;
    return response(502, { error: { message: 'upstream returned no content frame' } });
  }, {
    now: () => now,
    transientRetryDelaysMs: [8000, 20000],
    sleep: async ms => { exhaustedDelays.push(ms); },
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhaustedCalls, 3);
  assert.deepEqual(exhaustedDelays, [8000, 20000]);
  assert.equal(exhausted.failure.kind, 'upstream_empty_frame');
  const exhaustedState = JSON.parse(readFileSync(
    cascadeState.admissionPathFor(retryExhausted.routePath), 'utf8',
  ));
  assert.equal(exhaustedState.providers.web.failures, 1);
  assert.equal(exhaustedState.providers.studio.failures, 0);

  const empty200 = makeFixture('transient-empty-200');
  const empty200Delays = [];
  let empty200Calls = 0;
  const empty200Result = await empty200.ask(async () => {
    empty200Calls++;
    if (empty200Calls === 1) {
      return response(200, {
        model: 'gemini-web/gemini-4-neon',
        choices: [{ finish_reason: 'stop', message: { content: '' } }],
      });
    }
    return reply('gemini-web/gemini-4-neon');
  }, {
    now: () => now,
    transientRetryDelaysMs: [7],
    sleep: async ms => { empty200Delays.push(ms); },
  });
  assert.equal(empty200Result.ok, true);
  assert.equal(empty200Calls, 2);
  assert.deepEqual(empty200Delays, [7]);

  const timeoutRetry = makeFixture('transient-timeout');
  const timeoutDelays = [];
  let timeoutCalls = 0;
  const timeoutRetryResult = await timeoutRetry.ask(async () => {
    timeoutCalls++;
    if (timeoutCalls === 1) throw new Error('timeout');
    return reply('gemini-web/gemini-4-neon');
  }, {
    now: () => now,
    transientRetryDelaysMs: [5],
    sleep: async ms => { timeoutDelays.push(ms); },
  });
  assert.equal(timeoutRetryResult.ok, true);
  assert.equal(timeoutCalls, 2);
  assert.deepEqual(timeoutDelays, [5]);

  for (const [name, status, message, expectedKind] of [
    ['auth', 401, 'unauthenticated', 'auth'],
    ['challenge', 403, 'security challenge', 'security_challenge'],
    ['quota', 429, 'quota exhausted', 'quota'],
  ]) {
    const hardStop = makeFixture('transient-hard-stop-' + name);
    const hardDelays = [];
    let hardCalls = 0;
    const result = await hardStop.ask(async () => {
      hardCalls++;
      return response(status, { error: { message } });
    }, {
      now: () => now,
      transientRetryDelaysMs: [5, 5],
      sleep: async ms => { hardDelays.push(ms); },
    });
    assert.equal(result.ok, false, name);
    assert.equal(result.failure.kind, expectedKind, name);
    assert.equal(hardCalls, 1, name);
    assert.deepEqual(hardDelays, [], name);
  }

  const retryRouteChange = makeFixture('transient-retry-route-change');
  const retryRouteDelays = [];
  let retryRouteCalls = 0;
  let retryChangedOnce = false;
  const retryRouteResult = await retryRouteChange.ask(async () => {
    retryRouteCalls++;
    if (retryRouteCalls === 1) return response(502, { error: { message: 'upstream returned no content frame' } });
    return reply('gemini-web/gemini-4-neon');
  }, {
    now: () => now,
    routePath: retryRouteChange.routePath,
    transientRetryDelaysMs: [1, 1],
    sleep: async ms => {
      retryRouteDelays.push(ms);
      if (!retryChangedOnce) {
        retryChangedOnce = true;
        assert.ok(cascadeState.writeCascadeRoute(retryRouteChange.routePath, 0, { search: false }));
      }
    },
  });
  assert.equal(retryRouteResult.ok, true);
  assert.equal(retryRouteResult.routeChanged, undefined);
  assert.equal(retryRouteCalls, 2);
  assert.deepEqual(retryRouteDelays, [1]);
  console.log('PASS transient continuation: max two retries after completed tools, empty 200/timeout retry, hard-stop categories and route-change survival');

  const mutation = makeFixture('mutation');
  const mutationResult = runHookProcess(mutation, cliMockGateway, 2);
  assert.equal(mutationResult.terminationBehavior, 'terminate');
  assert.equal(readFileSync(join(mutation.root, 'out.txt'), 'utf8'), 'once');
  assert.match(mutationResult.injectSteps[0].errorMessage.userMessage, /out\.txt/);
  const mutationState = JSON.parse(readFileSync(cascadeState.admissionPathFor(mutation.routePath), 'utf8'));
  assert.equal(mutationState.providers.web.failures, 1);
  assert.equal(mutationState.requests.length, 2);
  console.log('PASS side effects: CLI terminates after write then failure and reports attempted effect');

  const duplicate = makeFixture('duplicate-write');
  let duplicateRequests = 0;
  const duplicateResult = await duplicate.ask(async (_url, init) => {
    const { model, messages } = JSON.parse(init.body);
    duplicateRequests++;
    if (duplicateRequests === 2) {
      writeFileSync(join(duplicate.root, 'out.txt'), 'external change');
    } else if (duplicateRequests === 3) {
      assert.match(messages.at(-1).content, /重复/);
      return reply(model);
    }
    return toolReply(model, [
      toolCall('duplicate-' + duplicateRequests, 'write_file', { path: 'out.txt', content: 'first result' }),
    ]);
  });
  assert.equal(duplicateResult.ok, true);
  assert.equal(duplicateRequests, 3);
  assert.equal(readFileSync(join(duplicate.root, 'out.txt'), 'utf8'), 'external change');

  const budget = makeFixture('budget');
  writeFileSync(join(budget.root, 'long.txt'), 'x'.repeat(8000));
  const bodies = [];
  let budgetNow = now;
  const budgetResult = await budget.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.ok(Buffer.byteLength(init.body) <= 98304);
    bodies.push(body);
    budgetNow += 11000;
    if (bodies.length === 9) {
      assert.equal(body.tools, undefined);
      return reply(body.model);
    }
    assert.ok(body.tools.length > 0);
    const calls = Array.from({ length: 4 }, (_, i) => toolCall(bodies.length + '-' + i, 'read_file', { path: 'long.txt' }));
    return toolReply(body.model, calls);
  }, { now: () => budgetNow });
  assert.equal(budgetResult.ok, true);
  assert.equal(budgetResult.executedTools.length, 32);
  assert.equal(bodies.length, 9);
  const toolOutput = bodies.flatMap(body => body.messages).filter(message => message.role === 'tool');
  assert.ok(toolOutput.length >= 32);
  assert.ok(toolOutput.every(message => message.content.length > 0 && message.content.length <= 8000));
  assert.ok(bodies.at(-1).messages.filter(message => message.role === 'tool').reduce((n, message) => n + message.content.length, 0) <= 32000);
  assert.ok(bodies.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('较早的内容已压缩')));
  assert.ok(bodies.at(-1).messages.findLast(message => message.role === 'tool').content.length > 3000);

  const batchBudget = makeFixture('batch-budget');
  let batchCalls = 0;
  const batchResult = await batchBudget.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (++batchCalls === 1) return toolReply(body.model, Array.from({ length: 3 }, (_, index) => toolCall('batch-' + index, 'write_file', { path: 'not-written-' + index, content: 'x' })));
    assert.equal(body.tools, undefined);
    assert.ok(body.messages.filter(message => message.role === 'tool').every(message => message.content.includes('整批未执行')));
    return reply(body.model);
  }, { maxToolRounds: 2 });
  assert.equal(batchResult.ok, true);
  assert.equal(batchResult.executedTools.length, 0);
  assert.equal(existsSync(join(batchBudget.root, 'not-written-0')), false);

  const wideOutput = makeFixture('wide-current-turn');
  let widthCalls = 0;
  const written = '中'.repeat(40000);
  const widthResult = await wideOutput.ask(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.ok(Buffer.byteLength(init.body) <= 98304);
    if (++widthCalls === 1) return toolReply(body.model, [toolCall('huge-write', 'write_file', { path: 'wide.txt', content: written })]);
    assert.ok(body.messages.some(message => message.content.includes('已完成的工具调用记录') && message.content.includes('wide.txt')));
    return reply(body.model);
  });
  assert.equal(widthResult.ok, true);
  assert.equal(readFileSync(join(wideOutput.root, 'wide.txt'),'utf8'), written);

  const payload = makeFixture('payload');
  const newest = '最新请求' + '新'.repeat(18_000);
  const messages = Array.from({ length: 30 }, () => ({ role: 'user', content: '旧'.repeat(3000) }));
  messages.push({ role: 'user', content: newest });
  assert.equal((await payload.ask(async (_url, init) => {
    assert.ok(Buffer.byteLength(init.body) <= 98304);
    const body = JSON.parse(init.body);
    assert.equal(body.messages.at(-1).content, newest);
    assert.ok(body.messages.length <= 25);
    return reply(body.model);
  }, { enableLocalTools: false }, lockedRoute, messages)).ok, true);
  const oversize = await payload.ask(async () => assert.fail('oversize new input sent'), {}, lockedRoute, [{ role: 'user', content: '超'.repeat(40_000) }]);
  assert.equal(oversize.ok, false);

  const expired = makeFixture('deadline');
  assert.equal((await expired.ask(async () => assert.fail('expired request sent'), {
    started: now - 540000, now: () => now, turnDeadlineMs: 540000,
  })).ok, false);
  for (const [name, offset, complexTurn, cap] of [
    ['plain', 0, false, 120000],
    ['complex', 0, true, 180000],
    ['reserve', 1005000, true, 15000],
  ]) {
    const fixture = makeFixture('timeout-budget-' + name);
    let markStarted;
    const requestStarted = new Promise(resolve => { markStarted = resolve; });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = fixture.ask(async (_url, init) => {
        markStarted();
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      }, { started: now - offset, now: () => now, complexTurn });
      await Promise.race([requestStarted, pending.then(() => assert.fail('request did not start'))]);
      let finished = false;
      pending.then(() => { finished = true; });
      mock.timers.tick(cap - 1);
      await Promise.resolve();
      assert.equal(finished, false);
      mock.timers.tick(1);
      assert.equal((await pending).failure.kind, 'timeout');
    } finally {
      mock.timers.reset();
    }
  }
  console.log('PASS long budgets: 32 tools, one tool-free summary, no empty results, rolling 8K/32K context, 96 KiB body, safe batch and deadline handling');

  assert.match(buildPromptCacheKey('conv-123', 'gemini-web/gemini-4-neon'), /^ag-cascade-[a-f0-9]{24}$/);
  assert.notEqual(buildPromptCacheKey('conv-123', 'gemini-web/gemini-4-neon'), buildPromptCacheKey('conv-456', 'gemini-web/gemini-4-neon'));
  assert.equal(buildPromptCacheKey('conv-123', 'ai-studio/gemini-4-neon-search'), '');

  // Session cache: tool history preservation, image stripping, invalidation, TTL, hysteresis trim
  const sessDir = join(testHome, 'web-sessions');
  const sessCfg = { webMultiTurn: true, cid: 'sess-1', webSessionDir: sessDir, webSessionTtlMs: 90 * 60 * 1000, maxHistoryMessages: 64, maxHistoryChars: 96000 };
  const sysMsg = 'SYSTEM-PREFIX-FIXED';
  const toolHistory = [
    { role: 'system', content: sysMsg },
    { role: 'user', content: [{ type: 'text', text: 'check this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'list_dir', content: '[FILE] a.txt' },
    { role: 'assistant', content: 'found a.txt' },
  ];
  assert.equal(saveWebSessionMessages(sessCfg, 'gemini-web/gemini-4-neon', toolHistory, 'check this', 'found a.txt', now), true);
  const rawCache = readFileSync(webSessionCachePath('sess-1', sessDir), 'utf8');
  assert.doesNotMatch(rawCache, /data:image\/png;base64/);
  assert.match(rawCache, /不包含原图/);

  const hit = loadWebSessionMessages(
    sessCfg,
    [{ role: 'user', content: 'check this' }, { role: 'assistant', content: 'found a.txt' }],
    'next question',
    sysMsg,
    now + 5000,
  );
  assert.ok(hit && hit.restored);
  assert.equal(hit.messages.some(m => m.role === 'tool' && m.tool_call_id === 'tc1'), true);
  assert.equal(hit.messages.at(-1).content, 'next question');

  assert.equal(loadWebSessionMessages(sessCfg, [{ role: 'user', content: 'check this' }, { role: 'assistant', content: 'DIFFERENT REPLY' }], 'next', sysMsg, now + 5000), null);
  assert.equal(loadWebSessionMessages(sessCfg, [{ role: 'user', content: 'check this' }, { role: 'assistant', content: 'found a.txt' }], 'next', 'CHANGED-SYSTEM', now + 5000), null);
  assert.equal(loadWebSessionMessages(sessCfg, [{ role: 'user', content: 'check this' }, { role: 'assistant', content: 'found a.txt' }], 'next', sysMsg, now + 91 * 60 * 1000), null);

  assert.equal(saveWebSessionMessages(sessCfg, 'ai-studio/gemini-4-neon-search', toolHistory, 'check this', 'found a.txt', now), false);
  assert.equal(loadWebSessionMessages(sessCfg, [{ role: 'user', content: 'check this' }, { role: 'assistant', content: 'found a.txt' }], 'next', sysMsg, now + 5000), null);

  // Hysteresis trim keeps prefix intact until threshold, then trims on user boundary
  const big = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 6; i++) {
    big.push({ role: 'user', content: 'u' + i });
    big.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'list_dir', arguments: '{}' } }] });
    big.push({ role: 'tool', tool_call_id: 'c' + i, name: 'list_dir', content: 'ok' });
    big.push({ role: 'assistant', content: 'a' + i });
  }
  assert.equal(trimHistoryWithHysteresis(big, 30, 96000).length, big.length);
  const trimmed = trimHistoryWithHysteresis(big, 12, 96000);
  assert.equal(trimmed[0].role, 'system');
  assert.equal(trimmed[1].role, 'user');
  assert.ok(trimmed.length < big.length);
  assert.equal(sanitizeMessagesForSessionCache([{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,XYZ' } }] }])[0].content.includes('base64'), false);
  clearWebSessionMessages(sessCfg);
  console.log('PASS preserved dormant session helpers: cache key, tool history, image stripping, TTL and trimming');

  // Reasoning effort default & overrides
  const defaultBody = hook.buildOutboundBody([{ role: "user", content: "hi" }], { model: "gemini-web/gemini-4-neon" }, false);
  assert.equal(defaultBody.reasoning_effort, "high");
  const studioBody = hook.buildOutboundBody([{ role: "user", content: "hi" }], { model: "ai-studio/gemini-4-neon", reasoningEffort: "xhigh" }, false);
  assert.equal(studioBody.reasoning_effort, "xhigh");
  const offBody = hook.buildOutboundBody([{ role: "user", content: "hi" }], { model: "gemini-web/gemini-4-neon", reasoningEffort: "off" }, false);
  assert.equal(offBody.reasoning_effort, undefined);
  const probeBody = hook.buildOutboundBody([{ role: "user", content: "hi" }], { model: "gemini-web/gemini-4-neon", probe: true }, false);
  assert.equal(probeBody.reasoning_effort, undefined);
  assert.equal(probeBody.max_tokens, 16);
  console.log("PASS reasoning_effort: defaults to high, supports override/off, omitted on probe");

} finally {
  globalThis.fetch = originalFetch;
  if (originalHome === undefined) delete process.env.WEB_CASCADE_HOME;
  else process.env.WEB_CASCADE_HOME = originalHome;
  if (originalLog === undefined) delete process.env.WEB_CASCADE_LOG_PATH;
  else process.env.WEB_CASCADE_LOG_PATH = originalLog;
  rmSync(testHome, { recursive: true, force: true });
}
