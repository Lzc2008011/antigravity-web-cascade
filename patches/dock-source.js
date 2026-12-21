// Cascade dock. Read only local model, quota, route, and event caches.
const cascadeDockRuntime = (() => {
  const runtimeHome = process.env.WEB_CASCADE_HOME || homedir();
  const configRoot = join(runtimeHome, '.gemini', 'config');
  const scripts = join(configRoot, 'scripts');
  const quotaPath = join(runtimeHome, '.config', 'magpie', 'quotas.json');
  const routePath = join(scripts, 'cascade-route.json');
  const eventsPath = join(scripts, 'web_cascade.log');
  const modelsUrl = 'http://127.0.0.1:3425/v1/models';
  const gatewayUrl = 'http://127.0.0.1:3425/v1/chat/completions';
  const proxyAdminFallback = 'http://127.0.0.1:8083';
  const proxyFailThreshold = 5;
  const modelTtlMs = 30_000;
  const probeRecentMs = 10_000;
  const memory = new Map();
  const inFlightProbes = new Map();
  const recentProbes = new Map();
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
  const defaultRoute = () => ({
    mode: 'auto',
    provider: 'web',
    model: 'gemini-4-neon',
    search: true,
    updatedAt: 0,
    probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 },
  });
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

  async function proxyAdminJson(base, token, path, method = 'GET') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
      const res = await fetch(base + path, {
        method,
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

  async function resetProxy() {
    try {
      const current = await proxyStatus();
      if (!current || !current.proxyId) return { ok: false, proxyStatus: current };
      const secrets = JSON.parse(
        readFileSync(join(runtimeHome, '.local', 'share', 'magpie-gemini-web', 'secrets.json'), 'utf8').replace(/^\uFEFF/, ''),
      );
      const token = String(secrets.adminToken || secrets.admin_token || '').trim();
      if (!token) return { ok: false, proxyStatus: current };
      await proxyAdminJson(proxyAdminOrigin(), token, `/admin/api/proxies/${current.proxyId}/reset`, 'POST');
      return { ok: true, proxyStatus: await proxyStatus() };
    } catch {
      return { ok: false, proxyStatus: null };
    }
  }

  function normalizeRoute(raw) {
    const base = defaultRoute();
    const route = raw && typeof raw === 'object' ? raw : {};
    const modes = new Set(['locked', 'auto', 'native']);
    const providers = new Set(['web', 'studio', 'native']);
    const probeStatuses = new Set(['idle', 'probing', 'ok', 'cooldown', 'error']);
    const p = route.probe && typeof route.probe === 'object' ? route.probe : {};
    const provider = providers.has(route.provider) ? route.provider : base.provider;
    return {
      mode: provider === 'native' ? 'native' : modes.has(route.mode) ? route.mode : base.mode,
      provider,
      model: typeof route.model === 'string' && route.model.trim() ? route.model.trim() : base.model,
      search: route.search !== false,
      updatedAt: Number(route.updatedAt) || 0,
      probe: {
        status: probeStatuses.has(p.status) ? p.status : 'idle',
        modelId: String(p.modelId || ''),
        message: String(p.message || ''),
        at: Number(p.at) || 0,
        until: Number(p.until) || 0,
      },
    };
  }

  function readRoute() {
    return cached(routePath, (raw) => normalizeRoute(JSON.parse(raw)), defaultRoute());
  }

  function writeRoute(route) {
    const next = normalizeRoute({ ...route, updatedAt: Date.now() });
    try {
      cascadeMkdirSync(scripts, { recursive: true });
      cascadeWriteFileSync(routePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
      memory.delete(routePath);
    } catch {}
    return next;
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

  function webCooldownUntil(web, now = Date.now()) {
    return (web?.slots || [])
      .filter((slot) => Number(slot.pct) <= 0 && Date.parse(slot.resetTime || '') > now)
      .reduce((max, slot) => Math.max(max, Date.parse(slot.resetTime) || 0), 0);
  }

  function probeForModel(route, studioModelId, now) {
    const probe = route.probe || defaultRoute().probe;
    const base = normalizeBaseModel(studioModelId);
    const probeBase = normalizeBaseModel(probe.modelId);
    if (!probe.modelId || !/^ai-studio\//i.test(probe.modelId) || !base || probeBase !== base) return null;
    if (probe.status === 'probing' || probe.status === 'error') return probe;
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
      if (probe?.status === 'probing') {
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
      } else if (quotaUntil) {
        state = '冷却中';
        cooling = true;
        probeMsg = '冷却中';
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
    void refreshModels();
    const now = Date.now();
    const cards = cached(quotaPath, readCards, {});
    const routeState = readRoute();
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

  function retryAfterMs(value, now = Date.now()) {
    const raw = String(value || '').trim();
    if (/^\d+$/.test(raw)) return Math.max(0, Number(raw) * 1000);
    const at = Date.parse(raw);
    return Number.isFinite(at) ? Math.max(0, at - now) : 0;
  }

  function recoveryText(until) {
    const date = new Date(Number(until));
    if (!Number.isFinite(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function probeFailure(res, body, quotaUntil, now = Date.now()) {
    const raw = String(body || '');
    let payload = {};
    const start = raw.indexOf('{');
    if (start >= 0) {
      try {
        const parsed = JSON.parse(raw.slice(start));
        if (parsed && typeof parsed === 'object') payload = parsed;
      } catch {}
    }
    const nested = payload?.error && typeof payload.error === 'object' ? payload.error : {};
    const code = String(nested.code || payload.code || '');
    const type = String(nested.type || payload.type || '');
    const detail = String(nested.message || (typeof payload.error === 'string' ? payload.error : '') || payload.message || payload.detail || '');
    const lower = [raw, code, type, detail].join(' ').toLowerCase();
    const delay = retryAfterMs(res?.headers?.get?.('retry-after') || '', now);
    const realUntil = Math.max(delay > 0 ? now + delay : 0, Number(quotaUntil) > now ? Number(quotaUntil) : 0);
    if (/ip_slot_full|rph\s+limit\s+reached|all\s+proxy\s+slots\s+full|per_ip_rph/i.test(lower)) {
      return {
        status: 'cooldown',
        until: 0,
        message: '本机 Gemini Web 后端单 IP 每小时请求上限已满（账号仍有余量），需等待过去 1 小时内的请求逐步释放，未切换模型',
      };
    }
    if (/rpm\s+limit|per[\s_-]*minute\s+limit|per_ip_rpm/i.test(lower)) {
      return {
        status: 'cooldown',
        until: realUntil,
        message: '触发每分钟速率限制（RPM），请稍等约 1 分钟后重试',
      };
    }
    if (/quota|usage\s+limit|insufficient[_\s-]*quota|resource_exhausted|resets?\s+in/i.test(lower)) {
      if (realUntil) {
        return {
          status: 'cooldown',
          until: realUntil,
          message: `账号或模型配额已耗尽（预计 ${recoveryText(realUntil)} 恢复）`,
        };
      }
      return {
        status: 'cooldown',
        until: 0,
        message: '账号或模型配额受限（未返回精确恢复时间）',
      };
    }
    if (res?.status === 429) {
      return {
        status: 'cooldown',
        until: realUntil,
        message: realUntil
          ? `请求受限（预计 ${recoveryText(realUntil)} 恢复）`
          : '请求受限（未返回精确恢复时间）',
      };
    }
    if (res?.status) return { status: 'error', until: 0, message: `网关返回 HTTP ${res.status}` };
    return {
      status: 'error',
      until: 0,
      message: (detail || raw).replace(/\s+/g, ' ').trim().slice(0, 120) || '网络请求失败',
    };
  }

  function probeModel(route, onTick, force = false) {
    const target = resolveModelId(route);
    if (!target) return Promise.resolve(null);
    if (inFlightProbes.has(target)) return inFlightProbes.get(target);
    const tick = () => {
      if (typeof onTick === 'function') onTick();
    };
    if (!force) {
      const recent = recentProbes.get(target);
      const elapsed = recent ? Date.now() - recent.at : Number.POSITIVE_INFINITY;
      if (recent && elapsed >= 0 && elapsed < probeRecentMs) {
        writeRoute({ ...route, probe: { ...recent.probe } });
        tick();
        return Promise.resolve(recent.probe);
      }
    }
    const job = (async () => {
      const cards = cached(quotaPath, readCards, {});
      const modelName = target.replace(/^ai-studio\//, '');
      const quotaUntil = route.provider === 'studio'
        ? cooldownFor(cards['ai-studio'], modelName, Date.now())
        : route.provider === 'web'
          ? webCooldownUntil(cards['gemini-web'], Date.now())
          : 0;
      if (!force && quotaUntil) {
        const probe = { status: 'cooldown', modelId: target, message: '冷却中', at: Date.now(), until: quotaUntil };
        writeRoute({ ...route, probe });
        tick();
        return probe;
      }
      writeRoute({
        ...route,
        probe: { status: 'probing', modelId: target, message: '测连中…', at: Date.now(), until: 0 },
      });
      tick();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let status = 'error';
      let message = '';
      let until = 0;
      try {
        const res = await fetch(gatewayUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Client-Name': 'antigravity-web-cascade-dock-probe',
          },
          body: JSON.stringify({
            model: target,
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 4,
            stream: false,
          }),
          signal: controller.signal,
        });
        const raw = await res.text();
        if (res.ok) {
          try {
            const data = JSON.parse(raw);
            if (Array.isArray(data?.choices) && data.choices.length) {
              status = 'ok';
              message = '已连通';
            } else {
              message = '响应缺少 choices';
            }
          } catch {
            message = '响应不是有效 JSON';
          }
        } else {
          const freshCards = cached(quotaPath, readCards, {});
          const freshUntil = route.provider === 'studio'
            ? cooldownFor(freshCards['ai-studio'], modelName, Date.now())
            : webCooldownUntil(freshCards['gemini-web'], Date.now());
          const failure = probeFailure(res, raw, freshUntil, Date.now());
          status = failure.status;
          message = failure.message;
          until = failure.until;
        }
      } catch (err) {
        message = err?.name === 'AbortError' ? '测连超时' : `连接失败：${String(err?.message || err).slice(0, 100)}`;
      } finally {
        clearTimeout(timer);
      }
      const probe = { status, modelId: target, message, at: Date.now(), until };
      recentProbes.set(target, { at: probe.at, probe: { ...probe } });
      const latest = readRoute();
      if (latest.mode === 'locked' && resolveModelId(latest) === target) {
        writeRoute({ ...latest, probe });
        tick();
      }
      return probe;
    })();
    inFlightProbes.set(target, job);
    const clear = () => {
      if (inFlightProbes.get(target) === job) inFlightProbes.delete(target);
    };
    job.then(clear, clear);
    return job;
  }

  function selectModel(provider, model, onTick) {
    const current = readRoute();
    if (provider === 'native') {
      const next = writeRoute({ ...current, mode: 'native', provider: 'native', model: '', search: current.search });
      onTick();
      return { ok: true, route: next };
    }
    if (provider !== 'web' && provider !== 'studio') return { ok: false, error: '无效渠道' };
    const base = normalizeBaseModel(model);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(base)) return { ok: false, error: '无效模型' };
    const next = writeRoute({ ...current, mode: 'locked', provider, model: base, search: current.search });
    void probeModel(next, onTick, false);
    return { ok: true, route: next, modelId: resolveModelId(next) };
  }

  function setAuto(onTick) {
    const current = readRoute();
    const next = writeRoute({
      ...current,
      mode: 'auto',
      provider: 'web',
      model: 'gemini-4-neon',
      search: true,
      probe: { status: 'idle', modelId: '', message: '', at: 0, until: 0 },
    });
    onTick();
    return { ok: true, route: next };
  }

  function toggleSearch(onTick) {
    const current = readRoute();
    const next = writeRoute({ ...current, search: !current.search });
    if (next.mode === 'locked' && next.provider === 'studio') void probeModel(next, onTick, true);
    else onTick();
    return { ok: true, route: next, search: next.search };
  }

  function forceProbe(onTick) {
    const current = readRoute();
    if (current.mode !== 'locked') return { ok: false, error: '仅锁定模型可强制测连' };
    void probeModel(current, onTick, true);
    return { ok: true, modelId: resolveModelId(current) };
  }

  return {
    snapshot,
    selectModel,
    setAuto,
    toggleSearch,
    forceProbe,
    refreshModels,
    readRoute,
    resolveModelId,
    probeModel,
    probeFailure,
    proxyStatus,
    resetProxy,
  };
})();

const cascadeDockSnapshot = async (cid) => cascadeDockRuntime.snapshot(cid);

function cascadeDockHandleInvoke(payload = {}, onTick = () => {}) {
  if (payload.action === 'cascadeSelectModel') {
    return {
      replyId: payload.replyId,
      silent: true,
      data: cascadeDockRuntime.selectModel(payload.provider, payload.model, onTick),
    };
  }
  if (payload.action === 'cascadeSetAuto') {
    return {
      replyId: payload.replyId,
      silent: true,
      data: cascadeDockRuntime.setAuto(onTick),
    };
  }
  if (payload.action === 'cascadeToggleSearch') {
    return {
      replyId: payload.replyId,
      silent: true,
      data: cascadeDockRuntime.toggleSearch(onTick),
    };
  }
  if (payload.action === 'cascadeProbe') {
    return {
      replyId: payload.replyId,
      silent: true,
      data: cascadeDockRuntime.forceProbe(onTick),
    };
  }
  if (payload.action === 'cascadeResetProxy') {
    return cascadeDockRuntime.resetProxy().then((data) => ({
      replyId: payload.replyId,
      silent: true,
      data,
    }));
  }
  return null;
}
