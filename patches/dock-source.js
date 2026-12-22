// Cascade dock P0-B: route changes are local and probes are explicit.
const cascadeDockRuntime = (() => {
  const runtimeHome = process.env.WEB_CASCADE_HOME || homedir();
  const configRoot = join(runtimeHome, '.gemini', 'config');
  const scripts = join(configRoot, 'scripts');
  const quotaPath = join(runtimeHome, '.config', 'magpie', 'quotas.json');
  const routePath = join(scripts, 'cascade-route.json');
  const eventsPath = join(scripts, 'web_cascade.log');
  const modelsUrl = 'http://127.0.0.1:3425/v1/models';
  const proxyAdminFallback = 'http://127.0.0.1:8083';
  const proxyFailThreshold = 5;
  const modelTtlMs = 30_000;
  const memory = new Map();
  const fallbackModels = {
    web: ['gemini-4-neon', 'gemini-4-hydrogen'],
    studio: [
      'gemini-4-neon', 'gemini-4-neon-search',
      'gemini-4-hydrogen', 'gemini-4-hydrogen-search',
      'gemini-helium', 'gemini-helium-search',
    ],
  };
  const modelLabels = {
    'gemini-4-neon': 'Neon',
    'gemini-4-hydrogen': 'Hydrogen',
    'gemini-helium': 'Helium',
  };
  const stateModule = () => cascadeImport(join(scripts, 'cascade_state.mjs'));
  let modelCache = {
    at: 0,
    promise: null,
    data: buildModels(fallbackModels.web, fallbackModels.studio),
  };

  function cached(file, parse, missing = null) {
    try {
      const st = statSync(file);
      const hit = memory.get(file);
      if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.data;
      let raw;
      if (file === eventsPath && st.size > 262144) {
        const fd = cascadeOpen(file, 'r');
        try {
          const buf = Buffer.alloc(262144);
          const count = cascadeRead(fd, buf, 0, buf.length, st.size - buf.length);
          raw = buf.toString('utf8', 0, count);
        } finally {
          cascadeClose(fd);
        }
      } else {
        raw = readFileSync(file, 'utf8');
      }
      const data = parse(raw.replace(/^\uFEFF/, ''));
      memory.set(file, { mtime: st.mtimeMs, size: st.size, data });
      return data;
    } catch {
      return missing;
    }
  }

  function friendlyName(id) {
    if (modelLabels[id]) return modelLabels[id];
    const raw = String(id || '')
      .replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i, '')
      .replace(/-search$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    return raw.replace(/\b\w/g, (c) => c.toUpperCase()) || String(id || '模型');
  }

  function normalizeBaseModel(value) {
    return String(value || '')
      .trim()
      .replace(/^gemini-web\//i, '')
      .replace(/^ai-studio\//i, '')
      .replace(/:high$/i, '')
      .replace(/-search$/i, '');
  }

  function buildModels(webIds, studioIds) {
    const order = (id) => {
      const idx = ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium'].indexOf(id);
      return idx < 0 ? 100 : idx;
    };
    const web = [...new Set(webIds.map(normalizeBaseModel).filter(Boolean))]
      .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
      .map((id) => ({ id, label: friendlyName(id), hasSearch: false }));
    const studioRaw = [...new Set(studioIds.map(normalizeBaseModel).filter(Boolean))];
    const searchIds = new Set(
      studioIds
        .map((id) => String(id || '').trim().replace(/^ai-studio\//i, '').replace(/:high$/i, ''))
        .filter((id) => /-search$/i.test(id))
        .map(normalizeBaseModel),
    );
    const studio = studioRaw
      .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
      .map((id) => ({ id, label: friendlyName(id), hasSearch: searchIds.has(id) }));
    return { web, studio };
  }

  function parseModelsPayload(payload) {
    const rows = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
          ? payload.models
          : [];
    const ids = rows.map((row) => typeof row === 'string' ? row : String(row?.id || row?.name || ''));
    return buildModels(
      ids.filter((id) => /^gemini-web\//i.test(id)),
      ids.filter((id) => /^ai-studio\//i.test(id)),
    );
  }

  async function refreshModels() {
    const now = Date.now();
    if (modelCache.promise) return modelCache.promise;
    if (modelCache.at && now - modelCache.at < modelTtlMs) return modelCache.data;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    modelCache.promise = fetch(modelsUrl, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = parseModelsPayload(await res.json());
        if (data.web.length || data.studio.length) {
          modelCache = { at: Date.now(), promise: null, data };
        } else {
          modelCache = { at: Date.now(), promise: null, data: modelCache.data };
        }
        return modelCache.data;
      })
      .catch(() => {
        modelCache = { at: Date.now(), promise: null, data: modelCache.data || buildModels(fallbackModels.web, fallbackModels.studio) };
        return modelCache.data;
      })
      .finally(() => clearTimeout(timer));
    return modelCache.promise;
  }

  function proxyAdminOrigin() {
    const cfg = cached(join(configRoot, 'web_cascade_config.json'), (raw) => JSON.parse(raw), {});
    try {
      const url = new URL(String(cfg?.geminiWebAdminUrl || proxyAdminFallback).trim());
      const host = url.hostname.toLowerCase();
      if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
        return proxyAdminFallback;
      }
      return url.origin;
    } catch {
      return proxyAdminFallback;
    }
  }

  function proxyTimestampMs(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return number > 10_000_000_000 ? number : number * 1000;
  }

  function safeProxyError(value) {
    return String(value || '')
      .replace(/https?:\/\/[^\s"']+\?[^\s"']*/gi, (match) => `${match.split('?')[0]}?<redacted>`)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
  }

  function computeProxyStatus(proxy, config, now = Date.now()) {
    const failCount = Math.max(0, Number(proxy?.fail_count ?? proxy?.failCount) || 0);
    const rawCooldown = Number(config?.proxy_cooldown_min ?? config?.cooldownMin);
    const cooldownMin = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 120;
    const lastUsed = proxyTimestampMs(proxy?.last_used ?? proxy?.lastUsed);
    const cooldownUntil = failCount >= proxyFailThreshold && cooldownMin > 0 && lastUsed
      ? lastUsed + cooldownMin * 60_000
      : 0;
    const remainingSec = cooldownUntil > now ? Math.ceil((cooldownUntil - now) / 1000) : 0;
    const inCooldown = failCount >= proxyFailThreshold && (cooldownMin <= 0 || cooldownUntil > now);
    return {
      available: true,
      inCooldown,
      failCount,
      threshold: proxyFailThreshold,
      cooldownMin,
      cooldownUntil,
      remainingSec,
      proxyId: Number.isInteger(proxy?.id) ? proxy.id : 0,
      lastError: safeProxyError(proxy?.last_error ?? proxy?.lastError),
    };
  }

  async function proxyAdminJson(base, token, path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
      const res = await fetch(base + path, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function proxyStatus() {
    try {
      const secrets = JSON.parse(
        readFileSync(join(runtimeHome, '.local', 'share', 'magpie-gemini-web', 'secrets.json'), 'utf8').replace(/^\uFEFF/, ''),
      );
      const token = String(secrets.adminToken || secrets.admin_token || '').trim();
      if (!token) return null;
      const base = proxyAdminOrigin();
      const [configPayload, proxiesPayload] = await Promise.all([
        proxyAdminJson(base, token, '/admin/api/config'),
        proxyAdminJson(base, token, '/admin/api/proxies'),
      ]);
      const items = Array.isArray(proxiesPayload?.items) ? proxiesPayload.items : [];
      const enabled = items.filter((proxy) => proxy?.enabled && Number.isInteger(proxy.id));
      const chosen = (enabled.length ? enabled : items.filter((proxy) => Number.isInteger(proxy?.id)))
        .sort((left, right) => (Number(right.fail_count) || 0) - (Number(left.fail_count) || 0) || Number(left.id) - Number(right.id))[0];
      if (!chosen) {
        return {
          available: true,
          inCooldown: false,
          failCount: 0,
          threshold: proxyFailThreshold,
          cooldownMin: Number(configPayload?.config?.proxy_cooldown_min) || 0,
          cooldownUntil: 0,
          remainingSec: 0,
          proxyId: 0,
          lastError: '',
        };
      }
      return computeProxyStatus(chosen, configPayload?.config || {});
    } catch {
      return null;
    }
  }

  async function readRoute() {
    const { readCascadeRoute } = await stateModule();
    return readCascadeRoute(routePath);
  }

  async function changeRoute(changes, onTick, expectedRevision) {
    const { IDLE_PROBE, readCascadeRoute, writeCascadeRoute } = await stateModule();
    const current = readCascadeRoute(routePath);
    const revision = expectedRevision ?? current.revision;
    if (revision !== current.revision) return { ok: false, error: '路由已更新，请刷新后重试' };
    const next = writeCascadeRoute(routePath, revision, { ...changes(current), probe: IDLE_PROBE });
    if (!next) return { ok: false, error: '路由已更新，请刷新后重试' };
    onTick();
    return { ok: true, route: next };
  }

  function resolveModelId(route) {
    if (route.mode === 'native' || route.provider === 'native') return '';
    if (route.provider === 'web') return `gemini-web/${normalizeBaseModel(route.model)}`;
    const base = normalizeBaseModel(route.model);
    const search = route.search !== false;
    const hit = (modelCache.data.studio || []).find((m) => m.id === base);
    const canSearch = hit ? hit.hasSearch : true;
    return `ai-studio/${base}${search && canSearch ? '-search' : ''}`;
  }

  function events(raw) {
    const map = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\[([^\]]+)\] (.+) conv=([\w-]+)$/.exec(line);
      if (!m) continue;
      const [, ts, msg, id] = m;
      let key, phase, label = '', model = '';
      if (msg === 'request web' || msg === 'request studio') {
        key = msg.slice(8);
        phase = 'sending';
      } else if (msg.startsWith('served via ')) {
        key = msg.includes('AI Studio') ? 'studio' : 'web';
        phase = 'served';
        const lm = /^served via (.+?)(?: model=([^\s]+))?(?: in \d+ms| tools=)/.exec(msg);
        label = lm?.[1]?.trim() || '';
        model = lm?.[2]?.trim() || '';
      } else if (/^(native reason=|passthrough \()/.test(msg)) {
        key = 'native';
        phase = 'native';
      } else {
        continue;
      }
      map.set(id, { key, phase, at: Date.parse(ts), label, model });
    }
    return map;
  }

  function readCards(raw) {
    const out = {};
    for (const entry of Object.values(JSON.parse(raw))) {
      const q = entry?.quota || {};
      const provider = q.provider;
      if (provider !== 'gemini-web' && provider !== 'ai-studio') continue;
      const at = Date.parse(q.readAt || entry.at) || 0;
      if (out[provider]?.at >= at) continue;
      const rows = Array.isArray(q.windows) ? q.windows : [];
      if (provider === 'gemini-web') {
        const slots = [];
        for (const w of rows) {
          if (w.aside || typeof w.used !== 'number') continue;
          const name = /^5\s*(h|hours?|小时)$/i.test(w.name)
            ? '5 小时'
            : /^(7\s*(days?|d|天)|week(?:ly)?|周额度)$/i.test(w.name)
              ? '周额度'
              : '';
          if (name) {
            slots.push({
              label: name,
              pct: Math.min(100, Math.max(0, Math.round(100 - w.used))),
              resetTime: w.resetsAt || '',
            });
          }
        }
        out[provider] = { at, slots };
      } else {
        const local = rows.find((w) => /今日用量|Today \(local\)/i.test(w.name));
        const usage = /([\d.,]+\s*[KMB万亿]?)\s*tokens?/i.exec(local?.display || '')?.[1]?.trim() || '';
        const notes = rows.filter((w) => w.aside).map((w) => String(w.display || ''));
        const ready = notes.some((v) => /^(账号就绪|就绪|Ready|使用中|In use)$/i.test(v));
        const issue = notes.some((v) => /^(需要重新登录|需要验证|服务受限|暂时不可用|Needs to sign in|Service restricted|Temporarily unavailable|Could not read cooldown|未能读取冷却)/i.test(v));
        const modelWindows = rows
          .filter((w) => !w.aside && typeof w.used === 'number')
          .map((w) => ({
            name: String(w.name || ''),
            used: Number(w.used),
            until: Date.parse(w.resetsAt) || 0,
            display: String(w.display || ''),
          }))
          .filter((w) => w.name);
        out[provider] = { at, usage, ready, issue: Boolean(q.error) || issue, modelWindows };
      }
    }
    return out;
  }

  function matchesModelWindow(windowName, modelId) {
    const base = normalizeBaseModel(modelId);
    const raw = String(windowName || '').trim();
    return raw === modelId ||
      raw === base ||
      raw === `${base}:high` ||
      /^(?:All models|所有模型)$/i.test(raw);
  }

  function cooldownFor(studio, modelId, now = Date.now()) {
    const rows = studio?.modelWindows || [];
    const hits = rows.filter((w) => matchesModelWindow(w.name, modelId));
    const active = hits
      .filter((w) => w.until > now && (w.used >= 100 || /冷却/i.test(w.display)))
      .sort((a, b) => b.until - a.until);
    if (active.length) return active[0].until;
    return hits
      .filter((w) => w.until > now && w.used >= 100)
      .reduce((max, w) => Math.max(max, w.until), 0);
  }

  function probeForModel(route, studioModelId, now) {
    const probe = route.probe || {};
    const base = normalizeBaseModel(studioModelId);
    const probeBase = normalizeBaseModel(probe.modelId);
    if (!probe.modelId || !/^ai-studio\//i.test(probe.modelId) || !base || probeBase !== base) return null;
    if (['probing', 'error', 'unknown'].includes(probe.status)) return probe;
    if (probe.status === 'cooldown' && (!probe.until || probe.until > now)) return probe;
    if (probe.status === 'ok' && probe.at >= 0) return probe;
    return null;
  }

  function studioModels(studio, route, now) {
    return (modelCache.data.studio || []).map((model) => {
      const quotaUntil = cooldownFor(studio, model.id, now);
      const probe = probeForModel(route, model.id, now);
      let state = '待核对';
      let cooling = false;
      let until = quotaUntil;
      let probeMsg = '';
      if (quotaUntil) {
        state = '冷却中';
        cooling = true;
        probeMsg = '冷却中';
      } else if (probe?.status === 'probing') {
        state = '测连中';
        probeMsg = probe.message || '测连中…';
      } else if (probe?.status === 'error') {
        state = '不可用';
        probeMsg = probe.message || '连接失败';
      } else if (probe?.status === 'cooldown') {
        state = '冷却中';
        cooling = true;
        until = probe.until || 0;
        probeMsg = probe.message || '冷却中';
      } else if (probe?.status === 'ok') {
        state = '可用';
        until = 0;
        probeMsg = probe.message || '已连通';
      } else if (probe?.status === 'unknown') {
        state = '结果未知';
        probeMsg = probe.message || '测连结果未知';
      } else if (studio?.issue) {
        state = '不可用';
        probeMsg = '账号或配额状态异常';
      } else if (studio?.ready) {
        state = '可用';
      }
      return {
        ...model,
        state,
        cooling,
        until,
        probeMsg,
        modelId: `ai-studio/${model.id}${route.search !== false && model.hasSearch ? '-search' : ''}`,
      };
    });
  }

  async function snapshot(cid) {
    let routeState;
    try {
      routeState = await readRoute();
    } catch {
      return { cid, enabled: false, routeError: '路由文件无法读取，接力已停止' };
    }
    void refreshModels();
    const now = Date.now();
    const cards = cached(quotaPath, readCards, {});
    const webCard = cards['gemini-web'];
    const studioCard = cards['ai-studio'];
    const pause = (key) => {
      const until = cached(join(scripts, `cascade-${key}.until`), Number, 0);
      return until > now ? until : 0;
    };
    const enabled = cached(join(configRoot, 'web_cascade_config.json'), (raw) => Boolean(JSON.parse(raw).enabled), false);
    let lastRoute = cid ? cached(eventsPath, events)?.get(cid) : null;
    if (lastRoute?.phase === 'sending' && now - lastRoute.at > 275000) lastRoute = null;
    const hot = studioCard?.modelWindows.filter((w) => w.until > now) || [];
    const cool = hot.filter((w) => w.used >= 100);
    const retry = pause('studio');
    const stale = (at) => !at || now - at > 600000;
    const today = studioCard?.at && new Date(studioCard.at).toDateString() === new Date(now).toDateString();
    const liveProxyStatus = await proxyStatus();
    const state = cool.length
      ? '冷却中'
      : retry
        ? '暂缓重试'
        : !studioCard
          ? '未读取'
          : studioCard.issue
            ? '待核对'
            : stale(studioCard.at)
              ? '待刷新'
              : hot.length
                ? '部分冷却'
                : studioCard.ready
                  ? '可用'
                  : '待刷新';
    return {
      cid,
      enabled,
      lastRoute: lastRoute || null,
      route: lastRoute || null,
      routeState,
      search: routeState.search,
      probe: routeState.probe,
      proxyStatus: liveProxyStatus,
      minute: Math.floor(now / 60000),
      web: {
        at: webCard?.at || 0,
        stale: stale(webCard?.at),
        retry: pause('web'),
        slots: (webCard?.slots || []).filter((w) => !w.resetTime || Date.parse(w.resetTime) > now),
        models: modelCache.data.web || [],
      },
      studio: {
        at: studioCard?.at || 0,
        state,
        usage: today ? studioCard.usage : '',
        until: cool.length ? Math.max(...cool.map((c) => c.until)) : retry || hot[0]?.until || 0,
        models: studioModels(studioCard, routeState, now),
      },
    };
  }

  function selectModel(provider, model, onTick, expectedRevision) {
    if (provider === 'native') {
      return changeRoute(() => ({ mode: 'native', provider: 'native', model: '' }), onTick, expectedRevision);
    }
    if (provider !== 'web' && provider !== 'studio') return { ok: false, error: '无效渠道' };
    const base = normalizeBaseModel(model);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(base)) return { ok: false, error: '无效模型' };
    return changeRoute(() => ({ mode: 'locked', provider, model: base }), onTick, expectedRevision);
  }

  function setAuto(onTick, expectedRevision) {
    return changeRoute(() => ({
      mode: 'auto', provider: 'web', model: 'gemini-4-neon', search: true,
    }), onTick, expectedRevision);
  }

  function toggleSearch(onTick, expectedRevision) {
    return changeRoute((current) => ({ search: !current.search }), onTick, expectedRevision);
  }

  async function forceProbe(onTick, expectedRevision) {
    const { readCascadeRoute, writeCascadeRoute } = await stateModule();
    const current = readCascadeRoute(routePath);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      return { ok: false, error: '路由已更新，请刷新后重试' };
    }
    if (current.mode !== 'locked') return { ok: false, error: '请先锁定需要测连的模型' };
    const at = Date.now();
    if (current.probe.status === 'cooldown' && current.probe.until > at) {
      return { ok: false, error: current.probe.message || '锁定路由仍在冷却中' };
    }
    if (current.probe.status === 'probing' && at - current.probe.at < 35_000) {
      return { ok: false, error: '已有测连正在进行' };
    }
    const modelId = resolveModelId(current);
    const pending = writeCascadeRoute(routePath, current.revision, {
      probe: { status: 'probing', modelId, message: '测连中…', at, until: 0 },
    });
    if (!pending) return { ok: false, error: '路由已更新，请刷新后重试' };
    onTick();
    let result;
    try {
      const { probeLockedRoute } = await cascadeImport(join(scripts, 'web_cascade_hook.mjs'));
      result = await probeLockedRoute({ configRoot, routePath, expectedRevision: pending.revision });
    } catch {
      result = { status: 'unknown', message: '测连结果未知', until: 0 };
    }
    const probe = { modelId, ...result, at: Date.now() };
    if (!writeCascadeRoute(routePath, pending.revision, { probe })) {
      return { ok: false, error: '测连期间路由已更新' };
    }
    onTick();
    return { ok: true, probe };
  }

  return { snapshot, selectModel, setAuto, toggleSearch, forceProbe, refreshModels, readRoute, proxyStatus };
})();

const cascadeDockSnapshot = (cid) => cascadeDockRuntime.snapshot(cid);

function cascadeDockHandleInvoke(payload = {}, onTick = () => {}) {
  const actions = {
    cascadeSelectModel: () => cascadeDockRuntime.selectModel(payload.provider, payload.model, onTick, payload.revision),
    cascadeSetAuto: () => cascadeDockRuntime.setAuto(onTick, payload.revision),
    cascadeToggleSearch: () => cascadeDockRuntime.toggleSearch(onTick, payload.revision),
    cascadeProbe: () => cascadeDockRuntime.forceProbe(onTick, payload.revision),
  };
  if (!Object.hasOwn(actions, payload.action)) return null;
  return Promise.resolve().then(actions[payload.action]).catch(() => ({
    ok: false, error: '无法更新路由，请检查路由文件后刷新',
  })).then((data) => ({ replyId: payload.replyId, silent: true, data }));
}
