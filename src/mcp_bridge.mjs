import { spawn, execFile } from 'node:child_process';
import { readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';

export const MCP_META_TOOLS = [
  { type: 'function', function: {
    name: 'mcp_list_tools',
    description: '列出可用的本地 MCP 服务，或发现指定服务的工具及参数。',
    parameters: { type: 'object', properties: {
      server: { type: 'string', description: '本地服务名。省略或留空时列出可用服务。' },
      query: { type: 'string', description: '可选关键词，按工具名或描述过滤指定服务的工具。' },
    } },
  } },
  { type: 'function', function: {
    name: 'mcp_call_tool',
    description: '调用已发现的本地 MCP 工具。Codex 的 codex_run 异步启动任务，返回 thread_id；codex_wait 会在本地分段等待完成。',
    parameters: { type: 'object', properties: {
      server: { type: 'string', description: 'mcp_list_tools 返回的本地服务名。' },
      tool: { type: 'string', description: '该服务的完整工具名。' },
      arguments: { type: 'object', description: '符合工具 inputSchema 的参数对象，无参数时传 {}。' },
    }, required: ['server', 'tool'] },
  } },
];

const plainObject = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const positiveInt = (value, fallback) => Number.isFinite(value) && value > 0
  ? Math.max(1, Math.floor(value)) : fallback;
function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return null; }
}

export function loadMcpBridgeConfig(cfg, scriptDir) {
  const raw = plainObject(cfg?.mcpBridge) ? cfg.mcpBridge : {};
  const configPath = typeof raw.configPath === 'string' && raw.configPath.trim()
    ? resolve(scriptDir, raw.configPath) : join(scriptDir, '..', 'mcp_config.json');
  let configMtimeMs = null;
  try { configMtimeMs = statSync(configPath).mtimeMs; } catch {}
  const disk = readJson(configPath)?.mcpServers;
  const servers = { ...(plainObject(disk) ? disk : {}), ...(plainObject(raw.servers) ? raw.servers : {}) };
  const allowedServers = Array.isArray(raw.allowedServers)
    ? [...new Set(raw.allowedServers.filter(name => typeof name === 'string' && name.trim()))] : [];
  const stdioServers = Object.create(null);
  const unavailableServers = [];
  const triggers = Object.create(null);
  const remoteOnlyNames = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!plainObject(server)) continue;
    if ('url' in server || 'httpUrl' in server || 'serverUrl' in server ||
        /^(https?|sse|streamable[-_]?http|oauth)$/i.test(server.type || server.transport)) {
      remoteOnlyNames.push(name);
      continue;
    }
    if (!allowedServers.includes(name) || typeof server.command !== 'string' || !server.command.trim()) continue;
    const env = Object.create(null);
    for (const [key, value] of Object.entries(plainObject(server.env) ? server.env : {})) {
      env[key] = typeof value === 'string'
        ? value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable) => process.env[variable] ?? '')
        : value;
    }
    const required = server.requiredEnv ?? [];
    if (!Array.isArray(required) || required.some(key => typeof key !== 'string' ||
        !String((Object.hasOwn(env, key) ? env[key] : process.env[key]) ?? '').trim())) {
      unavailableServers.push(name);
      continue;
    }
    stdioServers[name] = { ...server, env };
    const words = raw.triggers?.[name] ?? server.triggers;
    if (Array.isArray(words)) triggers[name] = words.filter(word => typeof word === 'string' && word.trim());
  }
  return {
    enabled: raw.enabled === true, configPath, configMtimeMs, allowedServers, stdioServers, remoteOnlyNames,
    unavailableServers, triggers,
    timeoutMs: positiveInt(raw.timeoutMs, 30000), maxOutputChars: positiveInt(raw.maxOutputChars, 20000),
    cacheTtlMs: positiveInt(raw.cacheTtlMs, 600000),
    toolFilters: plainObject(raw.toolFilters) ? raw.toolFilters : {},
    cachePath: join(scriptDir, '.mcp-tools-cache.json'),
  };
}

function toolAllowed(cfg, server, tool) {
  const filter = Object.hasOwn(cfg.toolFilters, server) ? cfg.toolFilters[server] : null;
  if (!filter) return true;
  if (Object.hasOwn(filter, 'allow') && (!Array.isArray(filter.allow) || !filter.allow.includes(tool))) return false;
  return !Array.isArray(filter.deny) || !filter.deny.includes(tool);
}

function truncate(text, limit) {
  if (text.length <= limit) return text;
  const suffix = '\n[输出已截断]';
  return limit <= suffix.length ? suffix.slice(0, limit) : text.slice(0, limit - suffix.length) + suffix;
}

function redactError(text, server) {
  const args = Array.isArray(server.args) ? server.args.filter(arg => typeof arg === 'string') : [];
  const values = [...Object.values(process.env).filter(value => value && value.length >= 4),
    ...Object.values(server.env || {}), ...args,
    ...args.map(arg => arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : ''), server.command];
  const secrets = [...new Set(values.filter(value => typeof value === 'string' && value.length))]
    .sort((a, b) => b.length - a.length);
  return secrets.reduce((result, secret) => result.split(secret).join('[已隐藏]'), text);
}

function formatResult(result, server, limit) {
  const parts = (Array.isArray(result?.content) ? result.content : []).map(block => {
    if (block?.type === 'text') return String(block.text ?? '');
    if (block?.type === 'resource') {
      const resource = block.resource || {};
      return typeof resource.text === 'string' ? resource.text : '[resource ' + (resource.mimeType || '') + ']';
    }
    return '[' + (block?.type || 'unknown') + ' 内容]';
  });
  let text = parts.join('\n');
  if (result?.isError) text = 'isError: true\n' + redactError(text, server);
  return truncate(text, limit);
}

function codexReports(result) {
  if (result?.isError) return [];
  const text = result?.content?.find(block => block?.type === 'text')?.text;
  if (typeof text !== 'string') return [];
  try {
    const value = JSON.parse(text);
    return (Array.isArray(value) ? value : [value]).filter(report => typeof report?.thread_id === 'string' && typeof report?.status === 'string');
  } catch { return []; }
}

// Include service definition identity so inline overrides cannot reuse stale disk discovery.
const serviceKey = (cfg, server) => createHash('sha256')
  .update(JSON.stringify(cfg.stdioServers[server])).digest('hex');

function readCache(cfg, server) {
  const entries = readJson(cfg.cachePath);
  if (!Array.isArray(entries)) return null;
  const entry = entries.find(item => item?.server === server && item.configPath === cfg.configPath &&
    item.configMtimeMs === cfg.configMtimeMs && item.serviceKey === serviceKey(cfg, server) &&
    Date.now() - item.fetchedAt >= 0 && Date.now() - item.fetchedAt < cfg.cacheTtlMs && Array.isArray(item.tools));
  return entry?.tools || null;
}

function writeCache(cfg, server, tools) {
  const temporary = cfg.cachePath + '.' + randomUUID() + '.tmp';
  try {
    const stored = readJson(cfg.cachePath);
    const entries = Array.isArray(stored) ? stored.filter(item => item?.server !== server) : [];
    entries.push({ server, configPath: cfg.configPath, configMtimeMs: cfg.configMtimeMs,
      serviceKey: serviceKey(cfg, server), fetchedAt: Date.now(), tools });
    writeFileSync(temporary, JSON.stringify(entries), 'utf8');
    renameSync(temporary, cfg.cachePath);
  } catch {
    try { unlinkSync(temporary); } catch {}
  }
}

function waitForExit(client, ms) {
  if (client.exited) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    client.exit.then(() => { clearTimeout(timer); resolve(true); });
  });
}

export function createMcpBridgeSession(bridgeCfg) {
  const clients = new Map();
  const retiring = new Set();
  const discoveries = new Map();
  const delegatedThreads = new Map();
  let closed = false;

  function service(server) {
    if (!bridgeCfg.enabled || closed) throw new Error('本地 MCP 桥接未启用或会话已关闭');
    if (typeof server !== 'string') throw new Error('MCP server 必须为字符串');
    if (bridgeCfg.remoteOnlyNames.includes(server)) throw new Error('宿主托管或远程 HTTP MCP 不可通过本地 stdio 桥接');
    if (bridgeCfg.unavailableServers.includes(server)) throw new Error('MCP 服务缺少必需的环境变量或 requiredEnv 配置无效');
    if (!bridgeCfg.allowedServers.includes(server) || !Object.hasOwn(bridgeCfg.stdioServers, server)) {
      throw new Error('MCP 服务不在白名单内或不是可用的本地 stdio 服务');
    }
    return bridgeCfg.stdioServers[server];
  }

  function retire(client, reason, immediate = false) {
    if (client.cleanup) return client.cleanup;
    if (clients.get(client.name) === client) clients.delete(client.name);
    client.closing = true;
    for (const pending of client.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    client.pending.clear();
    const child = client.child;
    client.cleanup = (async () => {
      child.stdin.end();
      if (!client.exited && (immediate || !await waitForExit(client, 500))) {
        if (process.platform === 'win32' && child.pid) {
          await new Promise(resolve => execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)],
            { windowsHide: true, timeout: 3000 }, () => resolve()));
        }
        if (!client.exited) { try { child.kill('SIGKILL'); } catch {} }
      }
      client.lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (!await waitForExit(client, 1000)) throw new Error('MCP 子进程未能及时退出');
    })();
    retiring.add(client.cleanup);
    // Event handlers may retire a client before closeAll starts waiting.
    client.cleanup.finally(() => retiring.delete(client.cleanup)).catch(() => {});
    return client.cleanup;
  }

  function failure(client, message) {
    // Raw stderr can contain credentials. Expose only bounded diagnostic metadata.
    return new Error(message + (client.stderr.length ? '（已捕获 stderr ' + client.stderr.length + ' 字符）' : ''));
  }

  function request(client, method, params, deadlineMs, timeoutMs = bridgeCfg.timeoutMs) {
    if (client.closing) return Promise.reject(new Error('MCP 子进程已关闭'));
    const remaining = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() - 4000 : Infinity;
    const timeout = Math.min(timeoutMs, Math.max(1000, remaining));
    const id = ++client.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => retire(client, failure(client, 'MCP ' + method + ' 请求超时'), true), timeout);
      client.pending.set(id, { resolve, reject, timer });
      try {
        client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch { retire(client, failure(client, 'MCP 请求写入失败'), true); }
    });
  }

  function connect(server, deadlineMs) {
    const definition = service(server);
    if (clients.has(server)) return clients.get(server).ready;
    let child;
    try {
      child = spawn(definition.command, Array.isArray(definition.args) ? definition.args : [], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, ...(definition.env || {}) },
        ...(typeof definition.cwd === 'string' ? { cwd: definition.cwd } : {}),
      });
    } catch { throw new Error('MCP 子进程启动失败'); }
    const client = { name: server, child, pending: new Map(), nextId: 0, stderr: '', exited: false, closing: false };
    let signalExit;
    client.exit = new Promise(resolve => { signalExit = resolve; });
    client.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    clients.set(server, client);
    const fail = message => { if (!client.closing) retire(client, failure(client, message), true); };
    child.stderr.setEncoding('utf8').on('data', chunk => { client.stderr = (client.stderr + chunk).slice(0, 2000); });
    child.on('exit', () => { client.exited = true; signalExit(); fail('MCP 子进程已退出'); });
    child.on('error', () => {
      if (!child.pid) { client.exited = true; signalExit(); }
      fail('MCP 子进程启动或运行失败');
    });
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => fail('MCP stdio 通信失败'));
    client.lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.jsonrpc !== '2.0' || !client.pending.has(message.id) || message.method) return;
      const pending = client.pending.get(message.id);
      client.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const code = Number.isInteger(message.error.code) ? ' (' + message.error.code + ')' : '';
        pending.reject(failure(client, 'MCP JSON-RPC 错误' + code));
      } else pending.resolve(message.result);
    });
    client.ready = (async () => {
      try {
        await request(client, 'initialize', {
          protocolVersion: '2024-11-05', capabilities: {},
          clientInfo: { name: 'web-cascade-mcp-bridge', version: '0.2.0' },
        }, deadlineMs);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return client;
      } catch (error) { retire(client, error, true); throw error; }
    })();
    return client.ready;
  }

  async function discover(server, deadlineMs) {
    const cached = readCache(bridgeCfg, server);
    if (cached) return cached;
    if (discoveries.has(server)) return discoveries.get(server);
    const pending = (async () => {
      const client = await connect(server, deadlineMs);
      const tools = [];
      let cursor;
      for (let page = 0; page < 10; page++) {
        const result = await request(client, 'tools/list', cursor ? { cursor } : {}, deadlineMs);
        if (!Array.isArray(result?.tools)) throw new Error('MCP tools/list 返回格式无效');
        for (const tool of result.tools) {
          if (typeof tool?.name !== 'string') continue;
          tools.push({ name: tool.name, description: String(tool.description || '').slice(0, 600),
            inputSchema: plainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object' } });
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      writeCache(bridgeCfg, server, tools);
      return tools;
    })();
    discoveries.set(server, pending);
    try { return await pending; } finally { discoveries.delete(server); }
  }

  function rememberCodex(result) {
    const reports = codexReports(result);
    for (const report of reports) delegatedThreads.set(report.thread_id, report);
    return reports;
  }

  function pendingThreads() {
    return [...delegatedThreads.values()].filter(report => ['inProgress', 'waitingForInput'].includes(report.status))
      .map(report => ({ thread_id: report.thread_id, status: report.status, turn_id: report.turn_id, pending_requests: report.pending_requests }));
  }

  const session = {
    listServers() {
      return { servers: bridgeCfg.enabled && !closed ? Object.keys(bridgeCfg.stdioServers) : [],
        note: '仅本地 stdio 可桥接，宿主 OAuth 远程 MCP 不可直接桥接' };
    },
    async listTools(server, query, deadlineMs) {
      service(server);
      const keyword = typeof query === 'string' ? query.trim().toLowerCase() : '';
      return (await discover(server, deadlineMs)).filter(tool => toolAllowed(bridgeCfg, server, tool.name) &&
        (!keyword || (tool.name + ' ' + tool.description).toLowerCase().includes(keyword)));
    },
    async callTool(server, tool, args = {}, deadlineMs, checkRoute) {
      const definition = service(server);
      if (typeof tool !== 'string' || !tool.trim() || !toolAllowed(bridgeCfg, server, tool)) throw new Error('MCP 工具不符合 toolFilters 规则或名称无效');
      if (!plainObject(args)) throw new Error('MCP arguments 必须是纯对象');
      const client = await connect(server, deadlineMs);
      if (server === 'codex' && tool === 'codex_wait') {
        const desired = Number.isInteger(args.wait_seconds) && args.wait_seconds >= 0 ? Math.min(args.wait_seconds, 1800) : 240;
        const until = Math.min(Date.now() + desired * 1000, Number.isFinite(deadlineMs) ? deadlineMs - 5000 : Infinity);
        const sliceMax = Math.max(0, Math.min(20, Math.floor((bridgeCfg.timeoutMs - 5000) / 1000)));
        let result;
        do {
          checkRoute?.();
          const slice = Math.max(0, Math.min(sliceMax, Math.floor((until - Date.now()) / 1000)));
          result = await request(client, 'tools/call', { name: tool, arguments: { ...args, wait_seconds: slice } }, deadlineMs);
          const reports = rememberCodex(result);
          checkRoute?.();
          if (!reports.length || result?.isError || desired === 0 || sliceMax === 0 ||
              (args.mode === 'any' ? reports.some(report => report.status !== 'inProgress') : reports.every(report => report.status !== 'inProgress'))) break;
          if (Date.now() < until && slice === 0) break;
          if (Date.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, until - Date.now()))));
        } while (Date.now() < until);
        return formatResult(result, definition, bridgeCfg.maxOutputChars);
      }
      if (server === 'codex' && ['codex_run', 'codex_review', 'codex_respond', 'codex_steer'].includes(tool)) {
        checkRoute?.();
        // Startup/approval may take time, but never block the transport for the worker's entire execution.
        const result = await request(client, 'tools/call', { name: tool, arguments: { ...args, wait_seconds: 0 } }, deadlineMs, Math.max(bridgeCfg.timeoutMs, 90000));
        rememberCodex(result);
        return formatResult(result, definition, bridgeCfg.maxOutputChars);
      }
      const result = await request(client, 'tools/call', { name: tool, arguments: args }, deadlineMs);
      if (server === 'codex' && tool === 'codex_models' && !result?.isError) {
        try {
          const models = JSON.parse(result.content?.find(block => block?.type === 'text')?.text || '');
          if (Array.isArray(models)) {
            return JSON.stringify(models.map(model => ({ id: model.id ?? model.model, name: model.displayName ?? model.name,
              ...(model.supportedReasoningEfforts?.length ? { efforts: model.supportedReasoningEfforts.map(effort => effort.reasoningEffort ?? effort) } : {}) })));
          }
        } catch {}
      }
      if (server === 'codex') rememberCodex(result);
      return formatResult(result, definition, bridgeCfg.maxOutputChars);
    },
    pendingCodexThreads: pendingThreads,
    async waitForPendingCodex(deadlineMs, checkRoute) {
      const running = pendingThreads().filter(report => report.status === 'inProgress');
      if (!running.length) return JSON.stringify(pendingThreads());
      const waitSeconds = Math.max(0, Math.min(1800, Math.floor((deadlineMs - Date.now() - 5000) / 1000)));
      return session.callTool('codex', 'codex_wait', { thread_ids: running.map(report => report.thread_id), mode: 'all', wait_seconds: waitSeconds }, deadlineMs, checkRoute);
    },
    async closeAll() {
      closed = true;
      for (const client of [...clients.values()]) retire(client, new Error('MCP 会话已关闭'));
      await Promise.allSettled(retiring);
    },
  };
  return session;
}
