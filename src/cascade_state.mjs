import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const IDLE_PROBE = Object.freeze({ status: 'idle', modelId: '', message: '', at: 0, until: 0 });
export const ADMISSION_FILE = 'cascade-admission.json';

const LOCK_WAIT_MS = 250;
const LOCK_STALE_MS = 5000;
// The upstream gateway timestamps arrivals independently of the hook. Allow a small transport margin.
const RATE_MINUTE_MS = 61500;
const RATE_HOUR_MS = 3600000;
const RATE_MINUTE_LIMIT = 6;
export const RATE_HOUR_LIMIT = 180;
const COOLDOWN_SECOND_MS = 300000;
const COOLDOWN_HALF_OPEN_FAILURE_MS = 900000;
const EMPTY_COOLDOWN = Object.freeze({ failures: 0, until: 0, reason: '' });
const PROVIDERS = ['web', 'studio'];
export const PROVIDER_CONCURRENCY = Object.freeze({ web: 1, studio: 2 });
const MAX_ADMISSION_LEASES = 8;
export const MAX_ROUTE_SESSIONS = 200;
const MAX_SESSION_ID_LENGTH = 200;

export function isAccountFailure(reason) {
  return reason === 'auth' || reason === 'security_challenge';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJson(path, missing) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error?.code === 'ENOENT' && missing !== undefined) return missing;
    throw error;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function reclaimStaleLock(lock) {
  try {
    if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return;
    for (const entry of readdirSync(lock)) {
      const owner = /^owner-(\d+)-[\da-f-]+$/i.exec(entry);
      if (!owner) return;
      try {
        process.kill(Number(owner[1]), 0);
        return;
      } catch (err) {
        if (err.code !== 'ESRCH') return;
      }
      rmdirSync(join(lock, entry));
    }
    rmdirSync(lock);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function acquireLock(lock, waitMs = LOCK_WAIT_MS) {
  const started = Date.now();
  const owner = join(lock, `owner-${process.pid}-${randomUUID()}`);
  for (;;) {
    try {
      mkdirSync(lock);
      mkdirSync(owner);
      // A competing stale-lock cleanup can overlap the empty-directory creation.
      // Enter the transaction only while this marker is the sole owner.
      if (readdirSync(lock).length === 1) return owner;
      rmdirSync(owner);
    } catch (error) {
      if (!['EEXIST', 'ENOENT'].includes(error?.code)) throw error;
    }
    reclaimStaleLock(lock);
    if (Date.now() - started >= waitMs) throw new Error('cascade state lock timeout');
    sleepSync(5);
  }
}

function transaction(path, update, waitMs = LOCK_WAIT_MS) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const lock = path + '.lock';
  const owner = acquireLock(lock, waitMs);
  try {
    return update();
  } finally {
    try {
      rmdirSync(owner);
      rmdirSync(lock);
    } catch {}
  }
}

function atomicJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const fd = openSync(temporary, 'wx');
    try {
      writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function normalizeProbe(raw) {
  if (raw === undefined) return { ...IDLE_PROBE };
  if (!isPlainObject(raw)) throw new Error('invalid probe state');
  const statuses = new Set(['idle', 'probing', 'ok', 'cooldown', 'error', 'unknown']);
  return {
    status: statuses.has(raw.status) ? raw.status : 'idle',
    modelId: String(raw.modelId || ''),
    message: String(raw.message || ''),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0,
    until: Number.isFinite(Number(raw.until)) ? Number(raw.until) : 0,
  };
}

export function normalizeSessionId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || id.length > MAX_SESSION_ID_LENGTH || /[\r\n\0]/.test(id)) return '';
  return id;
}

function normalizeRouteSpec(raw, fallback) {
  if (!isPlainObject(raw)) throw new Error('route must be an object');
  const base = isPlainObject(fallback) ? fallback : {};
  const mode = raw.mode === undefined ? base.mode : raw.mode;
  const provider = raw.provider === undefined ? base.provider : raw.provider;
  const model = raw.model === undefined ? (base.model ?? '') : raw.model;
  const search = raw.search === undefined ? base.search : raw.search;
  if (!['auto', 'locked', 'native'].includes(mode)) throw new Error('invalid route mode');
  if (!['web', 'studio', 'native'].includes(provider)) throw new Error('invalid route provider');
  if (mode === 'native' && provider !== 'native') throw new Error('native mode requires native provider');
  if (provider === 'native' && mode !== 'native') throw new Error('native provider requires native mode');
  if (mode === 'locked' && (typeof model !== 'string' || !model.trim())) {
    throw new Error('locked route requires a model');
  }
  if (model !== undefined && typeof model !== 'string') throw new Error('route model must be a string');
  if (search !== undefined && typeof search !== 'boolean') throw new Error('route search must be boolean');
  return {
    mode,
    provider,
    model: typeof model === 'string' ? model.trim() : '',
    search: search !== false,
  };
}

function normalizeSessionRecord(raw) {
  if (!isPlainObject(raw)) throw new Error('invalid route session');
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) >= 0
    ? Number(raw.updatedAt) : 0;
  return { ...normalizeRouteSpec(raw), updatedAt };
}

function normalizeRoute(raw) {
  if (!isPlainObject(raw)) throw new Error('route must be an object');
  const revision = raw.revision === undefined ? 0 : raw.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid route revision');
  const structured = isPlainObject(raw.default) || raw.version === 2 ||
    (raw.sessions !== undefined && isPlainObject(raw.sessions));
  let defaultSpec;
  const sessions = {};
  if (structured) {
    if (!isPlainObject(raw.default)) throw new Error('invalid default route');
    defaultSpec = normalizeRouteSpec(raw.default);
    const rawSessions = raw.sessions === undefined ? {} : raw.sessions;
    if (!isPlainObject(rawSessions)) throw new Error('invalid route sessions');
    const entries = Object.entries(rawSessions);
    if (entries.length > 2000) throw new Error('too many route sessions');
    for (const [key, value] of entries) {
      const id = normalizeSessionId(key);
      if (!id || id !== key) throw new Error('invalid route session id');
      sessions[key] = normalizeSessionRecord(value);
    }
  } else {
    defaultSpec = normalizeRouteSpec(raw);
  }
  return {
    version: 2,
    ...defaultSpec,
    default: defaultSpec,
    sessions: pruneSessions(sessions),
    revision,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    probe: normalizeProbe(raw.probe),
  };
}

function serializeRoute(route) {
  return {
    version: 2,
    ...route.default,
    default: route.default,
    sessions: route.sessions,
    revision: route.revision,
    updatedAt: route.updatedAt,
    probe: route.probe,
  };
}

function pruneSessions(sessions, keepId) {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_ROUTE_SESSIONS) return sessions;
  entries.sort((left, right) => {
    if (left[0] === keepId) return -1;
    if (right[0] === keepId) return 1;
    return (Number(right[1]?.updatedAt) || 0) - (Number(left[1]?.updatedAt) || 0);
  });
  return Object.fromEntries(entries.slice(0, MAX_ROUTE_SESSIONS));
}

export function specEquals(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  return left.mode === right.mode &&
    left.provider === right.provider &&
    (left.model || '') === (right.model || '') &&
    (left.search !== false) === (right.search !== false);
}

export function resolveSessionRoute(route, sessionId) {
  const normalized = normalizeRoute(route);
  const id = normalizeSessionId(sessionId);
  const record = id && normalized.sessions[id] ? normalized.sessions[id] : null;
  const spec = record
    ? { mode: record.mode, provider: record.provider, model: record.model, search: record.search }
    : normalized.default;
  return {
    sessionId: id,
    bound: Boolean(record),
    source: record ? 'session' : 'default',
    spec,
    updatedAt: record?.updatedAt || normalized.updatedAt,
    isDefault: specEquals(spec, normalized.default),
  };
}

export function routeViewForSession(route, sessionId) {
  const normalized = normalizeRoute(route);
  const resolved = resolveSessionRoute(normalized, sessionId);
  return {
    ...normalized,
    ...resolved.spec,
    default: normalized.default,
    sessions: normalized.sessions,
    session: {
      id: resolved.sessionId,
      bound: resolved.bound,
      source: resolved.source,
      isDefault: resolved.isDefault,
      updatedAt: resolved.updatedAt,
    },
    isDefault: resolved.isDefault,
  };
}

export function readCascadeRoute(path) {
  try {
    return normalizeRoute(readJson(path));
  } catch (error) {
    const detail = error?.code === 'ENOENT' ? '文件不存在' : (error?.message || error?.code || error?.name);
    throw new Error(`cascade-route.json 无法读取或已损坏（${detail}），接力已中止`, { cause: error });
  }
}

export function routeRevisionMatches(path, revision) {
  try {
    return readCascadeRoute(path).revision === revision;
  } catch {
    return false;
  }
}

export function prepareSessionRoute(path, sessionId, now = Date.now()) {
  const id = normalizeSessionId(sessionId);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!id) return routeViewForSession(readCascadeRoute(path), '');
  return transaction(path, () => {
    const current = readCascadeRoute(path);
    const record = current.sessions[id];
    const sessions = pruneSessions({
      ...current.sessions,
      [id]: record
        ? { ...record, updatedAt: Math.max(at, Number(record.updatedAt) || 0) }
        : { ...current.default, updatedAt: at },
    }, id);
    const next = normalizeRoute({ ...serializeRoute(current), sessions });
    atomicJson(path, serializeRoute(next));
    return routeViewForSession(next, id);
  });
}

export function writeCascadeRoute(path, revision, changes, now = Date.now(), expectedProbe) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid expected route revision');
  if (!isPlainObject(changes)) throw new Error('route changes must be an object');
  return transaction(path, () => {
    const current = readCascadeRoute(path);
    if (current.revision !== revision) return null;
    const probeOnly = Object.keys(changes).length === 1 && Object.hasOwn(changes, 'probe');
    if (expectedProbe !== undefined &&
        JSON.stringify(current.probe) !== JSON.stringify(normalizeProbe(expectedProbe))) return null;
    if (!probeOnly && revision === Number.MAX_SAFE_INTEGER) throw new Error('路由 revision 已达上限');
    const { probe, ...routeChanges } = changes;
    const next = normalizeRoute({
      version: 2,
      default: Object.keys(routeChanges).length ? normalizeRouteSpec({ ...current.default, ...routeChanges }) : current.default,
      sessions: pruneSessions(current.sessions),
      updatedAt: probeOnly ? current.updatedAt : (Number.isFinite(Number(now)) ? Number(now) : Date.now()),
      revision: probeOnly ? revision : revision + 1,
      probe: probe !== undefined ? probe : current.probe,
    });
    atomicJson(path, serializeRoute(next));
    return next;
  });
}

export function writeDefaultRoute(path, revision, changes, now = Date.now(), expectedProbe) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid expected route revision');
  if (!isPlainObject(changes)) throw new Error('route changes must be an object');
  return transaction(path, () => {
    const current = readCascadeRoute(path);
    if (current.revision !== revision) return null;
    if (expectedProbe !== undefined &&
        JSON.stringify(current.probe) !== JSON.stringify(normalizeProbe(expectedProbe))) return null;
    if (revision === Number.MAX_SAFE_INTEGER) throw new Error('路由 revision 已达上限');
    const { probe, ...routeChanges } = changes;
    const next = normalizeRoute({
      version: 2,
      default: normalizeRouteSpec({ ...current.default, ...routeChanges }),
      sessions: pruneSessions(current.sessions),
      updatedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
      revision: revision + 1,
      probe: probe !== undefined ? probe : current.probe,
    });
    atomicJson(path, serializeRoute(next));
    return next;
  });
}

export function writeSessionRoute(path, revision, sessionId, changes, now = Date.now()) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid expected route revision');
  if (!isPlainObject(changes)) throw new Error('route changes must be an object');
  const id = normalizeSessionId(sessionId);
  if (!id) throw new Error('invalid session id');
  return transaction(path, () => {
    const current = readCascadeRoute(path);
    if (current.revision !== revision) return null;
    if (revision === Number.MAX_SAFE_INTEGER) throw new Error('路由 revision 已达上限');
    const { probe, ...routeChanges } = changes;
    const base = current.sessions[id] ? normalizeRouteSpec(current.sessions[id]) : current.default;
    const spec = normalizeRouteSpec({ ...base, ...routeChanges });
    const updatedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const sessions = pruneSessions({
      ...current.sessions,
      [id]: { ...spec, updatedAt },
    }, id);
    const next = normalizeRoute({
      version: 2,
      default: current.default,
      sessions,
      updatedAt,
      revision: revision + 1,
      probe: probe !== undefined ? probe : current.probe,
    });
    atomicJson(path, serializeRoute(next));
    return next;
  });
}

function normalizeCooldown(raw) {
  if (!isPlainObject(raw) || !Number.isInteger(raw.failures) || raw.failures < 0 || raw.failures > 3 ||
      !Number.isFinite(raw.until) || raw.until < 0) {
    throw new Error('invalid admission cooldown');
  }
  return { failures: raw.failures, until: raw.until, reason: typeof raw.reason === 'string' ? raw.reason : '' };
}

function emptyAdmission() {
  return {
    version: 3,
    account: { ...EMPTY_COOLDOWN },
    providers: { web: { ...EMPTY_COOLDOWN }, studio: { ...EMPTY_COOLDOWN } },
    leases: [],
    requests: [],
  };
}

function normalizeLease(raw, fallbackProvider) {
  const provider = raw?.provider ?? fallbackProvider;
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id ||
      !Number.isFinite(raw.until) || raw.until <= 0 || !PROVIDERS.includes(provider)) {
    throw new Error('invalid admission lease');
  }
  const ownerPid = raw.ownerPid;
  if (ownerPid !== undefined && (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || ownerPid > 0x7fffffff)) {
    throw new Error('invalid admission lease owner');
  }
  return { id: raw.id, until: raw.until, provider, ...(ownerPid === undefined ? {} : { ownerPid }) };
}

function withCompatLease(state) {
  return { ...state, lease: state.leases[0] || null };
}

function readBreaker(path) {
  const raw = readJson(path, emptyAdmission());
  if (!isPlainObject(raw)) throw new Error('invalid admission state');
  const next = emptyAdmission();
  if (raw.version === 3) {
    next.account = normalizeCooldown(raw.account);
    for (const key of PROVIDERS) next.providers[key] = normalizeCooldown(raw.providers?.[key]);
    const leases = raw.leases ?? [];
    if (!Array.isArray(leases) || leases.length > MAX_ADMISSION_LEASES) {
      throw new Error('invalid admission leases');
    }
    const ids = new Set();
    for (const lease of leases) {
      const normalized = normalizeLease(lease);
      if (ids.has(normalized.id)) throw new Error('duplicate admission lease');
      ids.add(normalized.id);
      next.leases.push(normalized);
    }
  } else if (raw.version === 2) {
    next.account = normalizeCooldown(raw.account);
    for (const key of PROVIDERS) next.providers[key] = normalizeCooldown(raw.providers?.[key]);
    if (raw.lease != null) next.leases.push(normalizeLease(raw.lease));
  } else if (raw.version === 1 || raw.version === undefined) {
    // Older files stored the Web breaker together with account and rate data.
    const previous = normalizeCooldown(raw);
    if (isAccountFailure(previous.reason)) next.account = previous;
    else next.providers.web = previous;
    if (raw.lease != null) next.leases.push(normalizeLease(raw.lease, 'web'));
  } else {
    throw new Error('unsupported admission state version');
  }
  const requests = raw.requests ?? [];
  if (!Array.isArray(requests) || requests.length > 10000 ||
      requests.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('invalid admission request history');
  }
  next.requests = requests;
  return next;
}

export function admissionPathFor(routePath) {
  return join(dirname(routePath), ADMISSION_FILE);
}

// One claim per user turn, independent of the per-POST admission lease.
export function claimCascadeTurn(path, key, terminal = '', claimNew = true) {
  if (typeof key !== 'string' || !key) throw new Error('invalid turn key');
  return transaction(path, () => {
    const current = readJson(path, null);
    const same = current?.key === key;
    if (same || terminal) {
      const notify = terminal === 'system' && !(same && current.notified);
      if (notify) atomicJson(path, { key, notified: true });
      return { allowed: false, notify };
    }
    if (claimNew) atomicJson(path, { key, notified: false });
    return { allowed: true, notify: false };
  });
}

function leaseIsActive(lease, at) {
  if (!lease || lease.until <= at) return false;
  if (lease.ownerPid === undefined) return true; // Existing leases expire by their original deadline.
  try {
    process.kill(lease.ownerPid, 0);
    return true;
  } catch (error) {
    // Only a confirmed missing process releases a lease. Access errors retain protection.
    return error?.code !== 'ESRCH';
  }
}

export function admitWeb(path, now = Date.now(), {
  provider = 'web', halfOpen = true, leaseMs = 540000, providerBlock,
} = {}) {
  if (!PROVIDERS.includes(provider)) throw new Error('invalid admission provider');
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const leaseDuration = Math.max(1, Number.isFinite(Number(leaseMs)) ? Number(leaseMs) : 540000);
  return transaction(path, () => {
    const state = readBreaker(path);
    const local = state.providers[provider];
    const activeLeases = state.leases.filter(lease => leaseIsActive(lease, at));
    if (activeLeases.length !== state.leases.length) {
      state.leases = activeLeases;
      atomicJson(path, state);
    }
    const limit = PROVIDER_CONCURRENCY[provider];
    const blocked = (scope, reason, until) => ({
      allowed: false, provider, scope, reason, until, failures: local.failures, halfOpen: false,
      limit, active: activeLeases.filter(lease => lease.provider === provider).length,
    });
    if (state.account.until > at) return blocked('account', state.account.reason || 'cooldown', state.account.until);
    const providerLeases = state.leases.filter(lease => lease.provider === provider);
    if (providerLeases.length >= limit) {
      return blocked('shared', 'inflight', Math.min(...providerLeases.map(lease => lease.until)));
    }

    const retained = state.requests.filter(stamp => stamp > at - RATE_HOUR_MS).sort((a, b) => a - b);
    const lastMinute = retained.filter(stamp => stamp > at - RATE_MINUTE_MS);
    if (lastMinute.length >= RATE_MINUTE_LIMIT) {
      return blocked('shared', 'rpm', lastMinute[lastMinute.length - RATE_MINUTE_LIMIT] + RATE_MINUTE_MS);
    }
    if (retained.length >= RATE_HOUR_LIMIT) {
      return blocked('shared', 'rph', retained[retained.length - RATE_HOUR_LIMIT] + RATE_HOUR_MS);
    }
    if (providerBlock?.until > at && providerBlock.until >= local.until) {
      return blocked('provider', providerBlock.reason, providerBlock.until);
    }
    if (local.until > at || (local.failures > 0 && !halfOpen)) {
      return blocked('provider', local.reason || 'cooldown', local.until);
    }

    const id = randomUUID();
    state.leases.push({ id, provider, until: at + leaseDuration, ownerPid: process.pid });
    state.requests = [...retained, at];
    atomicJson(path, state);
    return {
      allowed: true, provider, lease: id, until: 0, failures: local.failures,
      halfOpen: local.failures > 0, requests: state.requests.length,
      limit, active: providerLeases.length + 1,
    };
  });
}

export function settleWeb(path, admission, outcome, now = Date.now(), firstCooldownMs = 60000) {
  const provider = admission?.provider ?? 'web';
  if (!PROVIDERS.includes(provider)) throw new Error('invalid admission provider');
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const firstDelay = Math.max(0, Number.isFinite(Number(firstCooldownMs)) ? Number(firstCooldownMs) : 60000);
  const spec = typeof outcome === 'string' ? { type: outcome } : (outcome || {});
  return transaction(path, () => {
    const state = readBreaker(path);
    const local = state.providers[provider];
    const result = () => ({
      ...withCompatLease(state), failures: local.failures, until: Math.max(local.until, state.account.until),
    });
    const index = state.leases.findIndex(lease => lease.id === admission?.lease && lease.provider === provider);
    if (!admission?.lease || index < 0) {
      return result();
    }
    const suppliedUntil = Number.isFinite(Number(spec.until)) ? Number(spec.until) : 0;
    const duration = Math.max(0, Number(spec.cooldownMs) || 0);
    if (isAccountFailure(spec.reason)) {
      state.account.until = Math.max(state.account.until, suppliedUntil, at + Math.max(firstDelay, duration));
      state.account.reason = spec.reason;
    } else if (spec.type === 'success') {
      Object.assign(local, EMPTY_COOLDOWN);
    } else if (spec.type === 'cooldown') {
      local.until = Math.max(local.until, suppliedUntil, at + duration);
      local.reason = String(spec.reason || 'cooldown');
    } else if (spec.type === 'empty' || spec.type === 'failed') {
      if (provider === 'web' && (spec.type === 'empty' || local.failures > 0)) {
        local.failures = Math.min(3, local.failures + 1);
      }
      const delay = local.failures < 2 ? firstDelay
        : local.failures === 2 ? COOLDOWN_SECOND_MS : COOLDOWN_HALF_OPEN_FAILURE_MS;
      local.until = Math.max(local.until, suppliedUntil, at + delay);
      local.reason = spec.type === 'empty' ? 'upstream_empty_frame' : String(spec.reason || 'half_open_failed');
    }
    state.leases.splice(index, 1);
    atomicJson(path, state);
    return result();
  }, LOCK_STALE_MS + 1000);
}

export const admitRequest = admitWeb;
export const settleRequest = settleWeb;
