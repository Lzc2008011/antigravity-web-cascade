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
const RATE_MINUTE_MS = 60000;
const RATE_HOUR_MS = 3600000;
const RATE_MINUTE_LIMIT = 6;
const RATE_HOUR_LIMIT = 60;
const COOLDOWN_SECOND_MS = 300000;
const COOLDOWN_HALF_OPEN_FAILURE_MS = 900000;
const EMPTY_COOLDOWN = Object.freeze({ failures: 0, until: 0, reason: '' });
const PROVIDERS = ['web', 'studio'];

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

function acquireLock(lock) {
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
    if (Date.now() - started >= LOCK_WAIT_MS) throw new Error('cascade state lock timeout');
    sleepSync(5);
  }
}

function transaction(path, update) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const lock = path + '.lock';
  const owner = acquireLock(lock);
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

function validateRoute(route) {
  if (!isPlainObject(route)) throw new Error('route must be an object');
  if (!['auto', 'locked', 'native'].includes(route.mode)) throw new Error('invalid route mode');
  if (!['web', 'studio', 'native'].includes(route.provider)) throw new Error('invalid route provider');
  if (route.mode === 'native' && route.provider !== 'native') throw new Error('native mode requires native provider');
  if (route.provider === 'native' && route.mode !== 'native') throw new Error('native provider requires native mode');
  if (route.mode === 'locked' && (typeof route.model !== 'string' || !route.model.trim())) {
    throw new Error('locked route requires a model');
  }
  if (route.model !== undefined && typeof route.model !== 'string') throw new Error('route model must be a string');
  if (route.search !== undefined && typeof route.search !== 'boolean') throw new Error('route search must be boolean');
  const revision = route.revision === undefined ? 0 : route.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid route revision');
  return {
    ...route,
    revision,
    search: route.search !== false,
    probe: normalizeProbe(route.probe),
  };
}

export function readCascadeRoute(path) {
  try {
    return validateRoute(readJson(path));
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

export function writeCascadeRoute(path, revision, changes, now = Date.now()) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid expected route revision');
  if (!isPlainObject(changes)) throw new Error('route changes must be an object');
  return transaction(path, () => {
    const current = readCascadeRoute(path);
    if (current.revision !== revision) return null;
    if (revision === Number.MAX_SAFE_INTEGER) throw new Error('路由 revision 已达上限');
    const next = validateRoute({
      ...current,
      ...changes,
      updatedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
      revision: revision + 1,
    });
    atomicJson(path, next);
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
    version: 2,
    account: { ...EMPTY_COOLDOWN },
    providers: { web: { ...EMPTY_COOLDOWN }, studio: { ...EMPTY_COOLDOWN } },
    lease: null,
    requests: [],
  };
}

function readBreaker(path) {
  const raw = readJson(path, emptyAdmission());
  if (!isPlainObject(raw)) throw new Error('invalid admission state');
  const next = emptyAdmission();
  if (raw.version === 2) {
    next.account = normalizeCooldown(raw.account);
    for (const key of PROVIDERS) next.providers[key] = normalizeCooldown(raw.providers?.[key]);
  } else if (raw.version === 1 || raw.version === undefined) {
    // Older files stored the Web breaker together with account and rate data.
    const previous = normalizeCooldown(raw);
    if (isAccountFailure(previous.reason)) next.account = previous;
    else next.providers.web = previous;
  } else {
    throw new Error('unsupported admission state version');
  }
  if (raw.lease != null) {
    const provider = raw.version === 2 ? raw.lease?.provider : 'web';
    if (!isPlainObject(raw.lease) || typeof raw.lease.id !== 'string' || !raw.lease.id ||
        !Number.isFinite(raw.lease.until) || raw.lease.until <= 0 || !PROVIDERS.includes(provider)) {
      throw new Error('invalid admission lease');
    }
    next.lease = { id: raw.lease.id, until: raw.lease.until, provider };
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

export function admitWeb(path, now = Date.now(), {
  provider = 'web', halfOpen = true, leaseMs = 540000, providerBlock,
} = {}) {
  if (!PROVIDERS.includes(provider)) throw new Error('invalid admission provider');
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const leaseDuration = Math.max(1, Number.isFinite(Number(leaseMs)) ? Number(leaseMs) : 540000);
  return transaction(path, () => {
    const state = readBreaker(path);
    const local = state.providers[provider];
    const blocked = (scope, reason, until) => ({
      allowed: false, provider, scope, reason, until, failures: local.failures, halfOpen: false,
    });
    if (state.account.until > at) return blocked('account', state.account.reason || 'cooldown', state.account.until);
    if (state.lease?.until > at) return blocked('shared', 'inflight', state.lease.until);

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
    state.lease = { id, provider, until: at + leaseDuration };
    state.requests = [...retained, at];
    atomicJson(path, state);
    return {
      allowed: true, provider, lease: id, until: 0, failures: local.failures,
      halfOpen: local.failures > 0, requests: state.requests.length,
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
      ...state, failures: local.failures, until: Math.max(local.until, state.account.until),
    });
    if (!admission?.lease || admission.lease !== state.lease?.id || provider !== state.lease.provider) {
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
    state.lease = null;
    atomicJson(path, state);
    return result();
  });
}

export const admitRequest = admitWeb;
export const settleRequest = settleWeb;
