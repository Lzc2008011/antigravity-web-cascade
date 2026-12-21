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
const {
  classifyGatewayFailure,
  classifyGatewayFailureLive,
  computeProxyCooldown,
  queryLocalProxyStatus,
  sanitizeToolOutputForProvider,
  isRetryableGatewayFailure,
  isMutatingToolCall,
  evaluateRepeatedAction,
  runExternalCascadeLoop,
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

function responseHeaders(values = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => values[String(name).toLowerCase()] || '' },
    async text() { return '{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'; },
    async json() { return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }; },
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

function writeAdminFixture(root) {
  const dataDir = join(root, '.local', 'share', 'magpie-gemini-web');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'secrets.json'), JSON.stringify({ adminToken: 'fixture-test-value' }));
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

  const emptyFrame = classifyGatewayFailure({
    status: 502,
    now,
    error: 'upstream returned no content frame (raw 213 bytes)',
  });
  assert.equal(emptyFrame.kind, 'upstream_empty_frame');
  assert.equal(emptyFrame.cooldown, false);
  assert.equal(emptyFrame.retryable, false);
  assert.equal(emptyFrame.until, 0);
  assert.equal(emptyFrame.message, 'Gemini Web 上游返回空帧或断开连接（常见于长上下文叠加大量工具日志触发网页端拒答，非账号限流），已中止且未自动重试以防触发代理熔断；建议压缩上下文（/compact）或切其他模型');
  assert.equal(emptyFrame.probeMessage, '上游返回空帧/断连（建议压缩上下文或换模型）');

  const streamEof = classifyGatewayFailure({
    status: 502,
    now,
    error: 'StreamGenerate request ended with EOF (HTTP 502)',
  });
  assert.equal(streamEof.kind, 'upstream_empty_frame');
  assert.equal(streamEof.retryable, false);

  const proxyCircuit = classifyGatewayFailure({
    status: 503,
    now,
    error: '代理都在熔断冷却中',
  });
  assert.equal(proxyCircuit.kind, 'proxy_circuit');
  assert.equal(proxyCircuit.cooldown, true);
  assert.equal(proxyCircuit.retryable, false);
  assert.equal(proxyCircuit.until, 0);
  assert.equal(proxyCircuit.message, '本机 Gemini Web 代理已触发熔断冷却（通常由上游连续返回空帧或网络中断引起，非账号额度耗尽），请稍等或到后端管理面板重置代理后重试，未切换模型');
  assert.equal(proxyCircuit.probeMessage, '代理熔断冷却中（非额度耗尽，请稍等或重置代理）');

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
  console.log('PASS empty-frame and proxy-circuit classification: clear non-quota errors, never retryable');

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
  assert.match(realCooldown.message, /「重置代理」/);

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
  assert.equal(offlineFailure.message, '本机 Gemini Web 代理已触发熔断冷却（通常由上游连续返回空帧或网络中断引起，非账号额度耗尽），请稍等或到后端管理面板重置代理后重试，未切换模型');
  console.log('PASS proxy cooldown: live deadline, 48s copy, threshold boundary and unreachable fallback');

  const noisyOutput = '\x1b[31mred\x1b[0m\x00\x07\tkeep\nline\r';
  assert.equal(sanitizeToolOutputForProvider(noisyOutput, 'web'), 'red\tkeep\nline\r');
  const longOutput = 'a'.repeat(6123);
  const shortenedWebOutput = sanitizeToolOutputForProvider(longOutput, 'web');
  assert.ok(shortenedWebOutput.startsWith('a'.repeat(6000)));
  assert.ok(shortenedWebOutput.endsWith('...（已为 Gemini Web 通道截断剩余 123 字符，避免长日志触发上游空帧）'));
  assert.equal(
    sanitizeToolOutputForProvider('1234567890', 'gemini-web/gemini-4-neon', 5),
    '12345...（已为 Gemini Web 通道截断剩余 5 字符，避免长日志触发上游空帧）',
  );
  const studioOutput = `\x1b[31m${'s'.repeat(6500)}\x00`;
  assert.equal(sanitizeToolOutputForProvider(studioOutput, 'studio'), studioOutput);
  console.log('PASS provider tool-output sanitization: Web cleans and truncates, Studio stays unchanged');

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
    assert.equal(config.webMaxToolOutputChars, 6000);
  }

  const providerRoot = join(testHome, 'provider-output');
  mkdirSync(providerRoot, { recursive: true });
  const noisyLog = `\x1b[31mred\x1b[0m\x00${'x'.repeat(6100)}`;
  writeFileSync(join(providerRoot, 'noisy.log'), noisyLog, 'utf8');
  const providerBodies = [];
  let providerAttempt = 0;
  const providerResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'read noisy log' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      webMaxToolOutputChars: 6000,
      enableLocalTools: true,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'provider-output',
      fetch: async (_url, init) => {
        providerBodies.push(JSON.parse(init.body));
        providerAttempt++;
        return response(200, providerAttempt === 1
          ? {
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{ id: 'read-log', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'noisy.log' }) } }],
                },
                finish_reason: 'tool_calls',
              }],
            }
          : { choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] });
      },
    },
    providerRoot,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(providerResult.ok, true);
  const providerToolMessage = providerBodies.at(-1).messages.find(message => message.role === 'tool');
  assert.equal(
    providerToolMessage.content,
    sanitizeToolOutputForProvider(`1: ${noisyLog}`, 'web', 6000),
  );
  assert.doesNotMatch(providerToolMessage.content, /\x1B\[[0-9;]*[A-Za-z]|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/);
  assert.match(providerToolMessage.content, /已为 Gemini Web 通道截断剩余 \d+ 字符/);
  console.log('PASS loop tool output: Web tool results are sanitized before the next gateway request');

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

  let emptyFrameAttempts = 0;
  const emptyFrameResult = await runExternalCascadeLoop(
    [{ role: 'user', content: 'hi' }],
    {
      gatewayUrl: 'https://example.invalid/v1/chat/completions',
      timeoutMs: 180000,
      timeoutRetries: 1,
      maxToolRounds: 0,
      enableLocalTools: false,
      vision: { asked: false, seen: new Set() },
      started: Date.now(),
      cid: 'empty-frame',
      fetch: async () => {
        emptyFrameAttempts++;
        return response(502, { error: { message: 'upstream returned no content frame (raw 213 bytes)' } });
      },
    },
    testHome,
    { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 } },
  );
  assert.equal(emptyFrameResult.ok, false);
  assert.equal(emptyFrameResult.failure.kind, 'upstream_empty_frame');
  assert.equal(emptyFrameResult.failure.retryable, false);
  assert.equal(emptyFrameAttempts, 1);
  assert.match(emptyFrameResult.error, /已中止且未自动重试以防触发代理熔断/);
  console.log('PASS empty frame: Hook sent exactly one request and returned a clear non-retry explanation');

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
  const helperSource = `${markups.split('    const wcTitle')[0]}\nreturn { wcProbeStatusLabel, wcModelStateLabel, wcProxyStatusHtml, wcProxyRemainingSec };`;
  const escHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const { wcProbeStatusLabel, wcModelStateLabel, wcProxyStatusHtml, wcProxyRemainingSec } = new Function('escHtml', helperSource)(escHtml);
  const noCountdownProbe = { status: 'cooldown', until: 0, message: '本机 RPH 上限已满（等滚动小时释放）' };
  assert.equal(wcProbeStatusLabel(noCountdownProbe), '本机 RPH 上限已满（等滚动小时释放）');
  assert.equal(wcModelStateLabel({ state: '冷却中', until: 0, probeMsg: noCountdownProbe.message }), noCountdownProbe.message);
  assert.doesNotMatch(wcProbeStatusLabel(noCountdownProbe), /2m|冷却\s*·/);
  assert.equal(wcProxyStatusHtml({ inCooldown: false, failCount: 0, threshold: 5 }, now), '');
  const coolingMarkup = wcProxyStatusHtml({
    inCooldown: true,
    failCount: 5,
    threshold: 5,
    cooldownUntil: now + 48_000,
    lastError: 'upstream returned no content frame',
  }, now);
  assert.match(coolingMarkup, /代理熔断/);
  assert.match(coolingMarkup, /data-wc-proxy-countdown>剩 48s/);
  assert.match(coolingMarkup, /\d{2}:\d{2}/);
  assert.match(coolingMarkup, /data-wc-act="reset-proxy"/);
  assert.match(coolingMarkup, />重置代理<\/button>/);
  assert.equal(wcProxyRemainingSec({ cooldownUntil: now + 48_000 }, now + 1000), 47);
  assert.equal(wcProxyRemainingSec({ cooldownUntil: now }, now), 0);
  const residualMarkup = wcProxyStatusHtml({ inCooldown: false, failCount: 2, threshold: 5 }, now);
  assert.match(residualMarkup, /代理失败分 2\/5/);
  assert.match(residualMarkup, /data-wc-act="reset-proxy"/);
  assert.equal(wcProxyStatusHtml(null, now), '');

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

  const proxyDockRoot = join(testHome, 'proxy-dock');
  const proxyClock = { now };
  let proxyDockFailures = 5;
  let proxyResetPosts = 0;
  const proxyDockFetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith('/admin/api/config')) return response(200, { config: { proxy_cooldown_min: 1 } });
    if (target.endsWith('/admin/api/proxies/1/reset') && init.method === 'POST') {
      proxyResetPosts++;
      proxyDockFailures = 0;
      return response(200, { ok: true });
    }
    if (target.endsWith('/admin/api/proxies')) {
      return response(200, {
        items: [{
          id: 1,
          enabled: true,
          fail_count: proxyDockFailures,
          last_used: Math.floor((proxyClock.now - 12_000) / 1000),
          last_error: proxyDockFailures ? 'upstream returned no content frame' : '',
        }],
      });
    }
    if (target.endsWith('/v1/models')) return response(200, { data: [] });
    throw new Error('unexpected dock fixture URL');
  };
  const proxyDockRuntime = loadDockRuntime(proxyDockRoot, proxyDockFetch, proxyClock);
  writeAdminFixture(proxyDockRoot);
  const dockProxyStatus = await proxyDockRuntime.proxyStatus();
  assert.equal(dockProxyStatus.available, true);
  assert.equal(dockProxyStatus.inCooldown, true);
  assert.equal(dockProxyStatus.remainingSec, 48);
  const dockSnapshot = await proxyDockRuntime.snapshot('');
  assert.equal(dockSnapshot.proxyStatus.failCount, 5);
  proxyDockFailures = 3;
  const residualProxyStatus = await proxyDockRuntime.proxyStatus();
  assert.equal(residualProxyStatus.inCooldown, false);
  assert.equal(residualProxyStatus.failCount, 3);
  proxyDockFailures = 5;
  const resetResult = await proxyDockRuntime.resetProxy();
  assert.equal(resetResult.ok, true);
  assert.equal(resetResult.proxyStatus.failCount, 0);
  assert.equal(resetResult.proxyStatus.inCooldown, false);
  assert.equal(proxyResetPosts, 1);
  assert.equal(wcProxyStatusHtml(resetResult.proxyStatus, proxyClock.now), '');

  const dockUi = readFileSync(new URL('../patches/dock-ui.js', import.meta.url), 'utf8');
  const bindStart = dockUi.indexOf('    const bindCascadeDockActions=root=>{');
  const bindEnd = dockUi.indexOf('\n    };\n', bindStart);
  assert.ok(bindStart >= 0 && bindEnd > bindStart);
  const bindBlock = dockUi.slice(bindStart, bindEnd + '\n    };'.length);
  const resetCalls = [];
  const refreshCalls = [];
  const toastCalls = [];
  const makeBind = new Function(
    'invokeSidecar', 'invokeSidecarAsync', 'showToast',
    `let wcStudioCollapsed=true;${bindBlock};return bindCascadeDockActions;`,
  );
  const bindActions = makeBind(
    (payload) => refreshCalls.push(payload),
    async (payload) => {
      resetCalls.push(payload);
      return { ok: true, proxyStatus: resetResult.proxyStatus };
    },
    (message, isError) => toastCalls.push({ message, isError }),
  );
  const resetButton = {
    disabled: false,
    textContent: '重置代理',
    onclick: null,
    getAttribute: (name) => name === 'data-wc-act' ? 'reset-proxy' : null,
  };
  bindActions({ querySelectorAll: () => [resetButton] });
  resetButton.onclick({ stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(resetCalls, [{ action: 'cascadeResetProxy' }]);
  assert.deepEqual(refreshCalls, [{ action: 'refreshTelemetry' }]);
  assert.deepEqual(toastCalls, [{ message: '已重置', isError: false }]);
  assert.equal(resetButton.textContent, '已重置');

  console.log('PASS dock: in-flight merge, 10s reuse, forced re-probe, RPH until=0 and no-countdown labels');
  console.log('PASS proxy dock: compact render, countdown, reset action and healthy-state restoration');
} finally {
  if (originalHome === undefined) delete process.env.WEB_CASCADE_HOME;
  else process.env.WEB_CASCADE_HOME = originalHome;
  if (originalLog === undefined) delete process.env.WEB_CASCADE_LOG_PATH;
  else process.env.WEB_CASCADE_LOG_PATH = originalLog;
  rmSync(testHome, { recursive: true, force: true });
}
