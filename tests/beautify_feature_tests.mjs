import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cascadeState from '../src/cascade_state.mjs';
import { DOCK_COLLAPSED_STATE, inspectBeautifyFiles } from '../scripts/beautify_patch.mjs';

const lockedRoute = {
  mode: 'locked',
  provider: 'web',
  model: 'gemini-4-neon',
  search: true,
  revision: 0,
};

function dockSource() {
  return readFileSync(new URL('../patches/dock-source.js', import.meta.url), 'utf8');
}

function dockUiSource() {
  return readFileSync(new URL('../patches/dock-ui.js', import.meta.url), 'utf8');
}

function dockMarkupSource() {
  return readFileSync(new URL('../patches/dock-markup.js', import.meta.url), 'utf8');
}

function fixedDate(now) {
  class StubDate extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else super(now);
    }
  }
  StubDate.now = () => now;
  StubDate.parse = Date.parse;
  StubDate.UTC = Date.UTC;
  return StubDate;
}

function loadDockRuntime(root, options = {}) {
  const scripts = join(root, '.gemini', 'config', 'scripts');
  mkdirSync(scripts, { recursive: true });
  const routePath = join(scripts, 'cascade-route.json');
  if (!existsSync(routePath)) writeFileSync(routePath, JSON.stringify(lockedRoute));
  const now = options.now ?? Date.UTC(2026, 11, 23, 2, 0, 0);
  const processStub = {
    env: {
      WEB_CASCADE_HOME: root,
      LOCALAPPDATA: join(root, 'AppData', 'Local'),
      SystemRoot: 'C:\\Windows',
      ...(options.env || {}),
    },
    kill() {
      throw new Error('unexpected process.kill in isolated fixture');
    },
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.versions !== undefined ? { versions: options.versions } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  };
  const factory = new Function(
    'process', 'homedir', 'join', 'statSync', 'readFileSync', 'cascadeOpen', 'cascadeRead',
    'cascadeClose', 'Buffer', 'fetch', 'Date', 'cascadeImport', 'cascadeExistsSync',
    'cascadeWriteFileSync', 'cascadeSpawnSync', 'cascadeSpawn',
    `${dockSource()}\nreturn cascadeDockRuntime;`,
  );
  return factory(
    processStub,
    () => root,
    join,
    statSync,
    readFileSync,
    () => 0,
    () => 0,
    () => {},
    Buffer,
    options.fetch || (async () => assert.fail('dock attempted an unmocked network request')),
    fixedDate(now),
    async (path) => path.endsWith('cascade_state.mjs')
      ? cascadeState
      : { probeLockedRoute: async () => ({ status: 'unknown', until: 0, message: '' }) },
    existsSync,
    writeFileSync,
    options.spawnSync || (() => assert.fail('unexpected real Magpie CLI process')),
    options.spawn || (() => assert.fail('unexpected detached restart process')),
  );
}

function makeTempRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function extractBindActions(ui, initial = {}) {
  const start = ui.indexOf('const bindCascadeDockActions=');
  assert.ok(start >= 0, 'bindCascadeDockActions must exist');
  const bindSource = ui.slice(start);
  const factory = new Function(
    'invokeSidecarAsync',
    'invokeSidecar',
    'showToast',
    'routeError',
    'routeState',
    'localStorage',
    `let wcStudioCollapsed=${initial.studio ?? true};
     let wcWebCollapsed=${initial.web ?? true};
     let wcMagpieConfirmation=${JSON.stringify(initial.magpieConfirmation || '')};
     let wcMagpieBusy=false;
     ${bindSource}
     return {
       bindCascadeDockActions,
       state:()=>({wcStudioCollapsed,wcWebCollapsed,wcMagpieConfirmation})
     };`,
  );
  return factory(
    initial.invokeSidecarAsync || (async () => ({ ok: true })),
    initial.invokeSidecar || (() => {}),
    initial.showToast || (() => {}),
    initial.routeError || '',
    initial.routeState || { revision: 0 },
    initial.localStorage || { setItem() {} },
  );
}

function fakeElement(attrs = {}, options = {}) {
  const values = new Map(Object.entries(attrs));
  const classes = new Set();
  return {
    disabled: Boolean(options.disabled),
    textContent: options.text || '',
    onclick: null,
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      has(name) { return classes.has(name); },
    },
    getAttribute(name) { return values.has(name) ? values.get(name) : null; },
    setAttribute(name, value) { values.set(name, String(value)); },
  };
}

function fakeRoot(elements) {
  const bodies = new Map(elements.filter((element) => element.id).map((element) => [element.id, element]));
  return {
    querySelectorAll() { return elements; },
    getElementById(id) { return bodies.get(id) || null; },
  };
}

function renderDockUi(telemetry, initial = {}) {
  const ui = dockUiSource();
  const factory = new Function(
    'telemetry',
    'fmtDockReset',
    'wcMagpieConfirmation',
    'wcMagpieBusy',
    `let wcProxyTimer=0;
     let wcStudioCollapsed=true;
     let wcWebCollapsed=true;
     ${ui}
     return {
       webSummary, studioSummary, magpieStatus, magpieActionLabel,
       magpieConfirmLabel, magpieBlocked, magpieHint, magpieModel,
       routeModeLabel, wcMini
     };`,
  );
  return factory(
    telemetry,
    () => '05:00',
    initial.magpieConfirmation || '',
    Boolean(initial.magpieBusy),
  );
}

async function testWebCollapseAndNativeSelection() {
  const ui = dockUiSource();
  const markup = dockMarkupSource();
  assert.match(markup, /data-wc-act="toggle-web"/);
  assert.match(markup, /aria-controls="wcWebBody"/);
  assert.match(markup, /id="wcWebBody"/);
  assert.match(markup, /wcWebCollapsed\?' hidden':''/);
  assert.match(markup, /wc-summary/);
  assert.match(markup, /data-wc-provider="native"/);
  assert.match(markup, /wc-native-direct on/);
  assert.match(markup, /aria-pressed="true">原生直通/);

  const stored = new Map([['wc.web.collapsed', 'false'], ['wc.studio.collapsed', 'true']]);
  const initialized = new Function(
    'localStorage',
    `${DOCK_COLLAPSED_STATE}\nreturn {wcStudioCollapsed,wcWebCollapsed};`,
  )({
    getItem(key) { return stored.get(key) ?? null; },
    setItem(key, value) { stored.set(key, String(value)); },
  });
  assert.equal(initialized.wcWebCollapsed, false);
  assert.equal(initialized.wcStudioCollapsed, true);

  const webToggle = fakeElement({
    'data-wc-act': 'toggle-web',
    'aria-expanded': 'true',
  });
  const webBody = { id: 'wcWebBody', hidden: false };
  const studioToggle = fakeElement({
    'data-wc-act': 'toggle-studio',
    'aria-expanded': 'true',
  });
  const studioBody = { id: 'wcStudioBody', hidden: false };
  const calls = [];
  const actions = extractBindActions(ui, {
    web: false,
    studio: false,
    localStorage: {
      setItem(key, value) { stored.set(key, String(value)); },
    },
  });
  actions.bindCascadeDockActions(fakeRoot([webToggle, webBody, studioToggle, studioBody]));
  webToggle.onclick({ stopPropagation() {} });
  assert.equal(actions.state().wcWebCollapsed, true);
  assert.equal(webBody.hidden, true);
  assert.equal(webToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(stored.get('wc.web.collapsed'), 'true');
  webToggle.onclick({ stopPropagation() {} });
  assert.equal(webBody.hidden, false);
  assert.equal(webToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(stored.get('wc.web.collapsed'), 'false');
  studioToggle.onclick({ stopPropagation() {} });
  assert.equal(studioBody.hidden, true);
  assert.equal(stored.get('wc.studio.collapsed'), 'true');

  const nativeButton = fakeElement({
    'data-wc-act': 'select-model',
    'data-wc-provider': 'native',
  });
  const routing = extractBindActions(ui, {
    routeState: { revision: 7 },
    invokeSidecarAsync(payload) {
      calls.push(payload);
      return Promise.resolve({ ok: true });
    },
  });
  routing.bindCascadeDockActions(fakeRoot([nativeButton]));
  nativeButton.onclick({ stopPropagation() {} });
  assert.deepEqual(calls, [{
    action: 'cascadeSelectModel',
    revision: 7,
    provider: 'native',
    model: undefined,
  }]);

  const root = makeTempRoot('web-cascade-native-');
  try {
    const runtime = loadDockRuntime(root);
    const result = await runtime.selectModel('native', '', () => {}, 0);
    assert.equal(result.ok, true);
    assert.equal(result.route.revision, 1);
    assert.equal(result.route.mode, 'native');
    assert.equal(result.route.provider, 'native');
    assert.equal(result.route.model, '');
    const persisted = JSON.parse(readFileSync(
      join(root, '.gemini', 'config', 'scripts', 'cascade-route.json'),
      'utf8',
    ));
    assert.equal(persisted.revision, 1);
    assert.equal(persisted.mode, 'native');
    assert.equal(persisted.provider, 'native');
    assert.equal(persisted.model, '');

    const backToWeb = await runtime.selectModel('web', 'gemini-4-neon', () => {}, persisted.revision);
    assert.equal(backToWeb.ok, true);
    assert.equal(backToWeb.route.revision, 2);
    assert.equal(backToWeb.route.mode, 'locked');
    assert.equal(backToWeb.route.provider, 'web');
    assert.equal(backToWeb.route.model, 'gemini-4-neon');
    const backToAuto = await runtime.setAuto(() => {}, backToWeb.route.revision);
    assert.equal(backToAuto.ok, true);
    assert.equal(backToAuto.route.revision, 3);
    assert.equal(backToAuto.route.mode, 'auto');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const disconnectedUi = renderDockUi({
    cascadeDock: {
      enabled: true,
      routeState: { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, revision: 0 },
      web: {
        slots: [{ label: '5 小时', pct: 80 }, { label: '周额度', pct: 62 }],
        models: [{ id: 'gemini-4-neon', label: 'Neon' }],
      },
      studio: { models: [] },
      magpie: {
        state: 'disconnected',
        action: 'reconnect',
        savedModel: 'magpie/codex/gpt-6.2-sol',
        reconnectModel: 'magpie/codex/gpt-6.2-sol',
        connected: false,
        inflight: false,
        error: '',
      },
    },
  });
  assert.match(disconnectedUi.webSummary, /Neon/);
  assert.match(disconnectedUi.webSummary, /5 小时 80%/);
  assert.match(disconnectedUi.webSummary, /周额度 62%/);
  assert.equal(disconnectedUi.magpieStatus, '已脱离 · 纯原生');
  assert.equal(disconnectedUi.magpieActionLabel, '重新接入');
  assert.equal(disconnectedUi.magpieModel, 'magpie/codex/gpt-6.2-sol');
  assert.equal(disconnectedUi.magpieBlocked, false);

  const inflightUi = renderDockUi({
    cascadeDock: {
      enabled: true,
      routeState: { mode: 'auto', provider: 'web', model: 'gemini-4-neon', search: true, revision: 0 },
      web: { slots: [], models: [] },
      studio: { models: [] },
      magpie: {
        state: 'connected',
        action: 'disconnect',
        model: 'magpie/codex/gpt-6.2-sol',
        inflight: true,
        inflightError: '检测到外部请求在途，请等待完成后再切换 Magpie',
        error: '',
      },
    },
  });
  assert.equal(inflightUi.magpieBlocked, true);
  assert.match(inflightUi.magpieHint, /在途/);
  assert.equal(inflightUi.magpieActionLabel, '移出 Magpie');
  console.log('PASS Beautify Web disclosure DOM/state and one-click native route/highlight');
}

function testAppliedJsonAndExecutableDiscovery() {
  const root = makeTempRoot('web-cascade-magpie-status-');
  const fallbackRoot = makeTempRoot('web-cascade-magpie-local-');
  try {
    const scripts = join(root, '.gemini', 'config', 'scripts');
    const localRoot = join(root, 'AppData', 'Local');
    const localCli = join(localRoot, 'Programs', 'magpie', 'magpie.com');
    const pathDir = join(root, 'pathbin');
    const pathCli = join(pathDir, 'magpie.com');
    const customApplied = join(root, 'override', 'applied.json');
    const localExe = join(localRoot, 'Programs', 'antigravity', 'Antigravity.exe');
    const electronExe = join(root, 'electron', 'Antigravity.exe');
    const nodeExe = join(root, 'node', 'node.exe');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(localRoot, 'Programs', 'magpie'), { recursive: true });
    mkdirSync(join(localRoot, 'Programs', 'antigravity'), { recursive: true });
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(join(root, 'override'), { recursive: true });
    mkdirSync(join(root, 'electron'), { recursive: true });
    mkdirSync(join(root, 'node'), { recursive: true });
    writeFileSync(join(scripts, 'cascade-route.json'), JSON.stringify(lockedRoute));
    writeFileSync(localCli, '');
    writeFileSync(pathCli, '');
    writeFileSync(localExe, '');
    writeFileSync(electronExe, '');
    writeFileSync(nodeExe, '');

    const runtime = loadDockRuntime(root, {
      env: { MAGPIE_APPLIED_PATH: customApplied },
    });
    const cases = [
      [{ antigravity: { fields: { model: 'magpie/codex/gpt-6.2-sol' } } }, true, 'magpie/codex/gpt-6.2-sol'],
      [{ antigravity: { model: 'magpie/codex/gpt-5.4' } }, true, 'magpie/codex/gpt-5.4'],
      [{ antigravity: 'magpie/codex/gpt-6.2-sol' }, true, 'magpie/codex/gpt-6.2-sol'],
      [{ antigravity: { enabled: false, fields: { model: 'magpie/codex/gpt-6.2-sol' } } }, false, 'magpie/codex/gpt-6.2-sol'],
    ];
    for (const [payload, connected, model] of cases) {
      writeFileSync(customApplied, JSON.stringify(payload));
      const status = runtime.magpieStatus();
      assert.equal(status.state, connected ? 'connected' : 'disconnected');
      assert.equal(status.connected, connected);
      assert.equal(status.model, model);
      assert.equal(status.action, connected ? 'disconnect' : 'reconnect');
      assert.equal(status.cli, localCli);
      if (!connected) assert.equal(status.reconnectModel, model);
    }

    writeFileSync(customApplied, '{broken');
    const broken = runtime.magpieStatus();
    assert.equal(broken.state, 'error');
    assert.equal(broken.action, '');
    assert.match(broken.error, /applied\.json/);

    rmSync(customApplied, { force: true });
    const missing = runtime.magpieStatus();
    assert.equal(missing.state, 'disconnected');
    assert.equal(missing.action, 'reconnect');
    assert.equal(missing.reconnectModel, 'magpie/codex/gpt-6.2-sol');

    writeFileSync(customApplied, JSON.stringify({
      antigravity: { fields: { model: 'magpie/codex/gpt-6.2-sol' } },
    }));
    const pathRuntime = loadDockRuntime(root, {
      env: { MAGPIE_APPLIED_PATH: customApplied, PATH: pathDir },
    });
    assert.equal(pathRuntime.magpieStatus().cli, pathCli);

    const electronRuntime = loadDockRuntime(root, {
      env: { MAGPIE_APPLIED_PATH: customApplied },
      execPath: electronExe,
      versions: { electron: '39.0.0' },
    });
    assert.equal(electronRuntime.magpieStatus().executable, electronExe);

    const nodeRuntime = loadDockRuntime(root, {
      env: { MAGPIE_APPLIED_PATH: customApplied },
      execPath: nodeExe,
      versions: { node: '24.0.0' },
    });
    assert.equal(nodeRuntime.magpieStatus().executable, localExe);

    const fallbackRuntime = loadDockRuntime(fallbackRoot, {
      env: { PATH: '' },
    });
    assert.equal(
      fallbackRuntime.magpieStatus().cli,
      join(fallbackRoot, 'AppData', 'Local', 'Programs', 'magpie', 'magpie.com'),
    );
    console.log('PASS Magpie applied.json parsing, PATH priority, LocalAppData fallback and Electron executable preference');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(fallbackRoot, { recursive: true, force: true });
  }
}

function testMagpieToggle() {
  const magpieButton = fakeElement({
    'data-wc-act': 'magpie-toggle',
    'data-wc-magpie-action': 'disconnect',
    'data-wc-label': '移出 Magpie',
  });
  const uiCalls = [];
  const uiActions = extractBindActions(dockUiSource(), {
    invokeSidecarAsync(payload) {
      uiCalls.push(payload);
      return Promise.resolve({ ok: true, action: 'disconnect' });
    },
  });
  uiActions.bindCascadeDockActions(fakeRoot([magpieButton]));
  magpieButton.onclick({ stopPropagation() {} });
  assert.equal(uiCalls.length, 0);
  assert.equal(magpieButton.textContent, '确认移出');
  assert.equal(uiActions.state().wcMagpieConfirmation, 'disconnect');
  magpieButton.onclick({ stopPropagation() {} });
  assert.equal(uiActions.state().wcMagpieConfirmation, '');
  assert.deepEqual(uiCalls, [{
    action: 'cascadeMagpieToggle',
    confirm: true,
    expectedAction: 'disconnect',
  }]);

  const root = makeTempRoot('web-cascade-magpie-');
  const scripts = join(root, '.gemini', 'config', 'scripts');
  const magpieConfig = join(root, '.config', 'magpie');
  const localPrograms = join(root, 'AppData', 'Local', 'Programs');
  const magpieCli = join(localPrograms, 'magpie', 'magpie.com');
  const antigravityExe = join(localPrograms, 'antigravity', 'Antigravity.exe');
  const appliedPath = join(magpieConfig, 'applied.json');
  const savedModelPath = join(scripts, 'cascade-magpie-antigravity.json');
  const admissionPath = join(scripts, 'cascade-admission.json');
  const launcherPath = join(scripts, 'cascade-magpie-restart.ps1');
  const originalModel = 'magpie/codex/gpt-6.2-sol';
  mkdirSync(join(localPrograms, 'magpie'), { recursive: true });
  mkdirSync(join(localPrograms, 'antigravity'), { recursive: true });
  mkdirSync(scripts, { recursive: true });
  mkdirSync(magpieConfig, { recursive: true });
  writeFileSync(magpieCli, '');
  writeFileSync(antigravityExe, '');
  writeFileSync(join(scripts, 'cascade-route.json'), JSON.stringify(lockedRoute));
  writeFileSync(appliedPath, JSON.stringify({
    antigravity: { at: '2026-12-22T20:50:59+08:00', fields: { model: originalModel } },
  }));

  const cliCalls = [];
  const restartCalls = [];
  let applied = JSON.parse(readFileSync(appliedPath, 'utf8'));
  const spawnSync = (command, args, options) => {
    cliCalls.push({ command, args, options });
    if (args[1] === 'disconnect') {
      delete applied.antigravity;
    } else {
      applied.antigravity = { fields: { model: args[1] } };
    }
    writeFileSync(appliedPath, JSON.stringify(applied));
    return { status: 0, stdout: '', stderr: '' };
  };
  const spawn = (command, args, options) => {
    restartCalls.push({ command, args, options, unref: false });
    const record = restartCalls.at(-1);
    return {
      pid: 4242,
      unref() { record.unref = true; },
    };
  };

  try {
    const runtime = loadDockRuntime(root, { spawnSync, spawn });
    let status = runtime.magpieStatus();
    assert.equal(status.state, 'connected');
    assert.equal(status.model, originalModel);
    assert.equal(status.action, 'disconnect');
    assert.equal(status.cli, magpieCli);

    const unconfirmed = runtime.toggleMagpie({});
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.code, 'confirmation_required');
    assert.equal(cliCalls.length, 0);

    writeFileSync(admissionPath, JSON.stringify({
      version: 2,
      lease: { id: 'inflight-fixture', until: Date.UTC(2026, 11, 23, 3, 0, 0) },
      requests: [],
    }));
    status = runtime.magpieStatus();
    assert.equal(status.inflight, true);
    const blocked = runtime.toggleMagpie({ confirm: true, expectedAction: 'disconnect' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'inflight');
    assert.equal(cliCalls.length, 0);
    writeFileSync(admissionPath, JSON.stringify({
      version: 3,
      leases: [
        { id: 'web-slot', provider: 'web', until: Date.UTC(2026, 11, 23, 3, 0, 0) },
        { id: 'studio-slot', provider: 'studio', until: Date.UTC(2026, 11, 23, 3, 0, 0) },
      ],
      requests: [],
    }));
    assert.equal(runtime.magpieStatus().inflight, true);
    writeFileSync(admissionPath, JSON.stringify({
      version: 3,
      leases: [{ id: 'expired-slot', provider: 'web', until: Date.UTC(2026, 11, 23, 1, 0, 0) }],
      requests: [],
    }));
    assert.equal(runtime.magpieStatus().inflight, false);
    writeFileSync(admissionPath, JSON.stringify({
      version: 3,
      leases: [],
      lease: { id: 'compat-active-slot', provider: 'web', until: Date.UTC(2026, 11, 23, 3, 0, 0) },
      requests: [],
    }));
    assert.equal(runtime.magpieStatus().inflight, true);
    assert.match(dockMarkupSource(), /magpie\.inflight\?'<span class="wc-magpie-warn">有请求在途/);
    rmSync(admissionPath, { force: true });

    const disconnected = runtime.toggleMagpie({
      confirm: true,
      expectedAction: 'disconnect',
    });
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.action, 'disconnect');
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0].args, ['antigravity', 'disconnect']);
    assert.equal(cliCalls[0].command, magpieCli);
    assert.equal(cliCalls[0].options.shell, false);
    assert.deepEqual(
      JSON.parse(readFileSync(savedModelPath, 'utf8')).model,
      originalModel,
    );
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(appliedPath, 'utf8')), 'antigravity'), false);
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].options.detached, true);
    assert.equal(restartCalls[0].options.stdio, 'ignore');
    assert.equal(restartCalls[0].options.windowsHide, true);
    assert.equal(restartCalls[0].unref, true);
    assert.ok(restartCalls[0].args.includes(launcherPath));
    assert.equal(
      restartCalls[0].args[restartCalls[0].args.indexOf('-Executable') + 1],
      antigravityExe,
    );
    assert.equal(
      restartCalls[0].args[restartCalls[0].args.indexOf('-BufferMilliseconds') + 1],
      '1500',
    );
    assert.equal(
      restartCalls[0].args[restartCalls[0].args.indexOf('-TimeoutSeconds') + 1],
      '30',
    );
    const launcher = readFileSync(launcherPath, 'utf8');
    assert.match(launcher, /Start-Sleep -Milliseconds \(\[Math\]::Max\(0, \$BufferMilliseconds\)\)/);
    assert.match(launcher, /CloseMainWindow/);
    assert.match(launcher, /Stop-Process -Id \$target\.Id -Force/);
    assert.match(launcher, /while \(@\(Get-Process -Name \$ProcessName -ErrorAction SilentlyContinue\)\.Count -gt 0/);
    assert.match(launcher, /Start-Process -FilePath \$Executable/);
    const bufferIndex = launcher.indexOf('Start-Sleep -Milliseconds');
    const closeIndex = launcher.indexOf('CloseMainWindow');
    const waitIndex = launcher.indexOf('while (@(Get-Process -Name $ProcessName');
    const startIndex = launcher.indexOf('Start-Process -FilePath $Executable');
    assert.ok(bufferIndex >= 0 && bufferIndex < closeIndex);
    assert.ok(closeIndex < waitIndex && waitIndex < startIndex);

    status = runtime.magpieStatus();
    assert.equal(status.state, 'disconnected');
    assert.equal(status.action, 'reconnect');
    assert.equal(status.savedModel, originalModel);
    assert.equal(status.reconnectModel, originalModel);

    const restartedRuntime = loadDockRuntime(root, { spawnSync, spawn });
    const disconnectedPersisted = restartedRuntime.magpieStatus();
    assert.equal(disconnectedPersisted.state, 'disconnected');
    assert.equal(disconnectedPersisted.reconnectModel, originalModel);

    const reconnected = restartedRuntime.toggleMagpie({
      confirm: true,
      expectedAction: 'reconnect',
    });
    assert.equal(reconnected.ok, true);
    assert.equal(reconnected.action, 'reconnect');
    assert.deepEqual(cliCalls.at(-1).args, ['antigravity', originalModel]);
    assert.equal(
      JSON.parse(readFileSync(appliedPath, 'utf8')).antigravity.fields.model,
      originalModel,
    );
    assert.equal(restartCalls.length, 2);

    rmSync(savedModelPath, { force: true });
    const appliedWithoutNode = JSON.parse(readFileSync(appliedPath, 'utf8'));
    delete appliedWithoutNode.antigravity;
    writeFileSync(appliedPath, JSON.stringify(appliedWithoutNode));
    const defaultReconnect = restartedRuntime.toggleMagpie({
      confirm: true,
      expectedAction: 'reconnect',
    });
    assert.equal(defaultReconnect.ok, true);
    assert.deepEqual(cliCalls.at(-1).args, ['antigravity', originalModel]);
    console.log('PASS Magpie confirm/inflight lock, disconnect/reconnect, model memory and delayed restart script');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const fallbackRoot = makeTempRoot('web-cascade-magpie-fallback-');
  try {
    const runtime = loadDockRuntime(fallbackRoot, {
      spawnSync() { assert.fail('fallback status must not execute CLI'); },
      spawn() { assert.fail('fallback status must not spawn restart'); },
    });
    const status = runtime.magpieStatus();
    assert.equal(
      status.cli,
      join(fallbackRoot, 'AppData', 'Local', 'Programs', 'magpie', 'magpie.com'),
    );
  } finally {
    rmSync(fallbackRoot, { recursive: true, force: true });
  }
}

function testPatchMarkers() {
  const hub = makeTempRoot('web-cascade-beautify-hub-');
  try {
    const injector = [
      'const disposeCascade = (()=>{ disposeCascade(); });',
      '${cascadeRows}',
      '${wcMini}',
      'data-wc-act="select-model"',
      'data-wc-act="toggle-studio"',
      'data-wc-act="toggle-web"',
      'data-wc-act="magpie-toggle"',
      'wc-native-direct',
      'wcWebBody',
      'let wcWebCollapsed',
      "let wcMagpieConfirmation = '';",
      'let wcMagpieBusy = false;',
      'data-wc-proxy-countdown',
      'm.state===\'结果未知\'',
      'bindCascadeDockActions(shadow);',
    ].join('\n');
    const server = [
      'cascadeDock: await cascadeDockSnapshot(cleanCid),',
      'function cascadeDockSnapshot() {}',
      'cascadeDockHandleInvoke(payload, () =>',
      'cascadeSelectModel',
      'cascadeMagpieToggle',
      'cascadeSpawnSync',
      'magpieStatus(now)',
      'magpieRestartBufferMs',
      'CloseMainWindow',
      'execPath',
      'cascadeMagpieToggle: () =>',
      'Date.now(), pending.probe)',
    ].join('\n');
    writeFileSync(join(hub, 'injector.mjs'), injector);
    writeFileSync(join(hub, 'server.mjs'), server);
    const inspected = inspectBeautifyFiles(hub);
    assert.equal(inspected.status, 'already_patched');
    assert.deepEqual(inspected.layers, {
      nativeUi: true,
      dockInjector: true,
      dockServer: true,
    });
    assert.match(DOCK_COLLAPSED_STATE, /wc\.studio\.collapsed/);
    assert.match(DOCK_COLLAPSED_STATE, /wc\.web\.collapsed/);
    assert.match(DOCK_COLLAPSED_STATE, /wcMagpieConfirmation/);
    assert.match(DOCK_COLLAPSED_STATE, /wcMagpieBusy/);

    const olderHub = makeTempRoot('web-cascade-beautify-older-hub-');
    try {
      writeFileSync(join(olderHub, 'injector.mjs'), [
        'const disposeCascade = (()=>{ disposeCascade(); });',
        '${cascadeRows}', '${wcMini}', 'data-wc-act="select-model"',
        'data-wc-act="toggle-studio"', 'data-wc-act="toggle-web"',
        'let wcWebCollapsed', 'data-wc-proxy-countdown', 'bindCascadeDockActions(shadow);',
      ].join('\n'));
      writeFileSync(join(olderHub, 'server.mjs'), [
        'cascadeDock: await cascadeDockSnapshot(cleanCid),',
        'function cascadeDockSnapshot() {}',
        'cascadeDockHandleInvoke(payload, () =>',
        'cascadeSelectModel',
        'probeLockedRoute',
      ].join('\n'));
      const older = inspectBeautifyFiles(olderHub);
      assert.equal(older.status, 'needs_patch');
      assert.equal(older.layers.dockInjector, false);
      assert.equal(older.layers.dockServer, false);
    } finally {
      rmSync(olderHub, { recursive: true, force: true });
    }
    console.log('PASS Beautify patch markers include Web disclosure, native button and Magpie controls');
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
}

function testUtf8PatchSources() {
  const files = [
    'patches/dock-source.js',
    'patches/dock-markup.js',
    'patches/dock-ui.js',
    'patches/dock-style.css',
    'patches/native-ui.js',
    'scripts/beautify_patch.mjs',
    'tests/beautify_feature_tests.mjs',
  ];
  for (const relative of files) {
    const bytes = readFileSync(new URL(`../${relative}`, import.meta.url));
    assert.equal(
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      false,
      `${relative} must not have a UTF-8 BOM`,
    );
    const text = bytes.toString('utf8');
    assert.equal(text.includes('\uFFFD'), false, `${relative} contains invalid UTF-8 replacement characters`);
    assert.ok(Buffer.from(text, 'utf8').equals(bytes), `${relative} must be clean UTF-8`);
  }
  console.log('PASS Beautify patch sources are clean UTF-8 without BOM or replacement characters');
}

export async function runBeautifyFeatureTests() {
  await testWebCollapseAndNativeSelection();
  testAppliedJsonAndExecutableDiscovery();
  testMagpieToggle();
  testPatchMarkers();
  testUtf8PatchSources();
}
