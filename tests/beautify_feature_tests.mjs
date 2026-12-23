import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as cascadeState from '../src/cascade_state.mjs';
import {
  applyBeautifyPatch,
  DOCK_COLLAPSED_STATE,
  inspectBeautifyFiles,
  resolveDefaultPatchDir,
} from '../scripts/beautify_patch.mjs';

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
    'wc',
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
    initial.wc || {},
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
       routeModeLabel, wcMini, scopeLabel, routeTitle, routeName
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
  assert.match(markup, /data-wc-act="set-default"/);
  assert.match(markup, /wc-set-default/);
  assert.match(markup, /已是默认/);
  assert.match(markup, /wc-scope/);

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
    assert.equal(persisted.version, 2);
    assert.equal(persisted.default.mode, 'native');
    assert.equal(persisted.default.provider, 'native');
    assert.equal(persisted.default.model, '');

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
      'data-wc-act="set-default"',
      'wc-set-default',
      'wc-scope',
      '未进入具体会话',
      'scopeLabel',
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
      'cascadeSetDefault',
      'setAsDefault',
      'writeSessionRoute',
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

function testPatchUpgradeAnchors() {
  const hub = makeTempRoot('web-cascade-beautify-upgrade-');
  const backupRoot = makeTempRoot('web-cascade-beautify-backup-');
  try {
    const injector = [
      'const disposeCascade = (()=>{ });',
      'disposeCascade();',
      'const upstream = `',
      "  let wcStudioCollapsed = (()=>{try{return localStorage.getItem('wc.studio.collapsed')!=='false'}catch{return true}})();",
      "  let wcWebCollapsed = (()=>{try{return localStorage.getItem('wc.web.collapsed')!=='false'}catch{return true}})();",
      "  let wcMagpieConfirmation = '';",
      '  let wcMagpieBusy = false;',
      '  const oldDock = ${cascadeRows} ${wcMini} data-wc-act="select-model" data-wc-act="toggle-studio" data-wc-proxy-countdown;',
      '  bindCascadeDockActions(shadow);',
      '        .dock { --wc-color: red; }',
      '        .q-row { margin-top: 5px; }',
      '    const wc=telemetry?.cascadeDock||{};',
      '    const oldUi=1;',
      '    const soonestReset = pickPrimaryReset(quotas);',
      '    const wcProxyRemainingSec=(proxyStatus,now=Date.now())=>{',
      '    const oldMarkup=1;',
      '    shadow.innerHTML = false;',
      '`;',
    ].join('\n');
    const server = [
      "import { spawn as cascadeSpawn, spawnSync as cascadeSpawnSync } from 'node:child_process';",
      "import { existsSync as cascadeExistsSync, writeFileSync as cascadeWriteFileSync } from 'node:fs';",
      "import { pathToFileURL as cascadeFileURL } from 'node:url';",
      'const payload = { cascadeDock: await cascadeDockSnapshot(cleanCid), };',
      'cascadeDockHandleInvoke(payload, () => {});',
      'cascadeSelectModel;',
      'probeLockedRoute;',
      '// Cascade dock P0-B: route changes are local and probes are explicit.',
      'const cascadeDockRuntime = (() => {})();',
      'const cascadeDockSnapshot = (cid) => cascadeDockRuntime.snapshot(cid);',
      'function startSelfReloadWatcher() {}',
      'CloseMainWindow;',
      'execPath;',
    ].join('\n');
    writeFileSync(join(hub, 'injector.mjs'), injector);
    writeFileSync(join(hub, 'server.mjs'), server);
    assert.equal(inspectBeautifyFiles(hub).status, 'needs_patch');

    const dry = applyBeautifyPatch({
      hubDir: hub,
      patchDir: resolveDefaultPatchDir(),
      backupRoot,
      dryRun: true,
    });
    assert.equal(dry.status, 'would_patch', dry.reason);
    assert.deepEqual(dry.files.sort(), ['injector.mjs', 'server.mjs']);

    const applied = applyBeautifyPatch({
      hubDir: hub,
      patchDir: resolveDefaultPatchDir(),
      backupRoot,
    });
    assert.equal(applied.status, 'patched', applied.reason);
    const inspected = inspectBeautifyFiles(hub);
    assert.equal(inspected.status, 'already_patched');
    const upgradedInjector = readFileSync(join(hub, 'injector.mjs'), 'utf8');
    assert.match(upgradedInjector, /data-wc-act="set-default"/);
    assert.match(upgradedInjector, /wc-scope/);
    const upgradedServer = readFileSync(join(hub, 'server.mjs'), 'utf8');
    assert.match(upgradedServer, /cascadeSetDefault/);
    assert.match(upgradedServer, /writeSessionRoute/);
    console.log('PASS Beautify patcher upgrades an older dock to session routing using verified anchors');
  } finally {
    rmSync(hub, { recursive: true, force: true });
    rmSync(backupRoot, { recursive: true, force: true });
  }
}

function testUtf8PatchSources() {
  const files = [];
  for (const dir of ['src', 'patches', 'scripts', 'tests', 'config']) {
    for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|js|css|json)$/i.test(entry.name)) {
        files.push(`${dir}/${entry.name}`);
      }
    }
  }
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
  console.log(`PASS all ${files.length} source files are clean UTF-8 without BOM or replacement characters`);
}

async function testSessionRoutingAndLegacyCompat() {
  const root = makeTempRoot('web-cascade-sessions-');
  try {
    const scripts = join(root, '.gemini', 'config', 'scripts');
    mkdirSync(scripts, { recursive: true });
    const routePath = join(scripts, 'cascade-route.json');
    const flat = {
      mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: false,
      revision: 3, updatedAt: 123, probe: { ...cascadeState.IDLE_PROBE },
    };
    writeFileSync(routePath, JSON.stringify(flat));

    const read = cascadeState.readCascadeRoute(routePath);
    assert.equal(read.version, 2);
    assert.equal(read.mode, 'locked');
    assert.equal(read.default.model, 'gemini-4-neon');
    assert.equal(read.search, false);
    assert.deepEqual(read.sessions, {});
    const inherited = cascadeState.resolveSessionRoute(read, 'conv-a');
    assert.equal(inherited.bound, false);
    assert.equal(inherited.source, 'default');
    assert.equal(inherited.spec.model, 'gemini-4-neon');

    const runtime = loadDockRuntime(root);
    const snap0 = await runtime.snapshot('conv-a');
    assert.equal(snap0.cid, 'conv-a');
    assert.equal(snap0.routeState.model, 'gemini-4-neon');
    assert.equal(snap0.routeState.session.bound, false);
    assert.equal(snap0.routeState.session.source, 'default');
    assert.equal(snap0.routeState.isDefault, true);

    const selected = await runtime.selectModel('web', 'gemini-4-hydrogen', () => {}, snap0.routeState.revision, 'conv-a');
    assert.equal(selected.ok, true);
    assert.equal(selected.route.model, 'gemini-4-hydrogen');
    let persisted = JSON.parse(readFileSync(routePath, 'utf8'));
    assert.equal(persisted.version, 2);
    assert.equal(persisted.default.model, 'gemini-4-neon');
    assert.equal(persisted.mode, 'locked');
    assert.equal(persisted.provider, 'web');
    assert.equal(persisted.model, 'gemini-4-neon');
    assert.equal(persisted.search, false);
    assert.equal(persisted.sessions['conv-a'].model, 'gemini-4-hydrogen');
    const snapA = await runtime.snapshot('conv-a');
    assert.equal(snapA.routeState.model, 'gemini-4-hydrogen');
    assert.equal(snapA.routeState.session.bound, true);
    assert.equal(snapA.routeState.session.source, 'session');
    assert.equal(snapA.routeState.isDefault, false);
    assert.equal(snapA.routeState.search, false);

    const selB = await runtime.selectModel('web', 'gemini-4-neon', () => {}, persisted.revision, 'conv-b');
    assert.equal(selB.ok, true);
    const beforeDefault = await runtime.snapshot('conv-a');
    const setDefault = await runtime.setAsDefault(() => {}, beforeDefault.routeState.revision, 'conv-a');
    assert.equal(setDefault.ok, true);
    assert.equal(setDefault.alreadyDefault, false);
    persisted = JSON.parse(readFileSync(routePath, 'utf8'));
    assert.equal(persisted.default.model, 'gemini-4-hydrogen');
    assert.equal(persisted.mode, 'locked');
    assert.equal(persisted.provider, 'web');
    assert.equal(persisted.model, 'gemini-4-hydrogen');
    assert.equal(persisted.sessions['conv-a'].model, 'gemini-4-hydrogen');
    assert.equal(persisted.sessions['conv-b'].model, 'gemini-4-neon');

    const snapC = await runtime.snapshot('conv-c');
    assert.equal(snapC.routeState.model, 'gemini-4-hydrogen');
    assert.equal(snapC.routeState.session.bound, false);
    assert.equal(snapC.routeState.isDefault, true);
    const again = await runtime.setAsDefault(() => {}, snapC.routeState.revision, 'conv-c');
    assert.equal(again.ok, true);
    assert.equal(again.alreadyDefault, true);
    const snapB = await runtime.snapshot('conv-b');
    assert.equal(snapB.routeState.model, 'gemini-4-neon');
    assert.equal(snapB.routeState.session.bound, true);
    const snapA2 = await runtime.snapshot('conv-a');
    assert.equal(snapA2.routeState.model, 'gemini-4-hydrogen');
    assert.equal(snapA2.routeState.session.bound, true);

    for (let i = 0; i < 220; i++) {
      cascadeState.prepareSessionRoute(routePath, 'bulk-' + i, 1_800_000_000_000 + i * 1000);
    }
    persisted = JSON.parse(readFileSync(routePath, 'utf8'));
    assert.equal(Object.keys(persisted.sessions).length, cascadeState.MAX_ROUTE_SESSIONS);
    assert.equal(persisted.sessions['bulk-219'].model, 'gemini-4-hydrogen');
    assert.equal(persisted.sessions['bulk-0'], undefined);
    assert.equal(persisted.sessions['conv-b'], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const boundUi = renderDockUi({
    cascadeDock: {
      cid: 'conv-ui',
      enabled: true,
      routeState: {
        mode: 'locked', provider: 'web', model: 'gemini-4-hydrogen', search: true, revision: 5,
        session: { id: 'conv-ui', bound: true, source: 'session', isDefault: false },
        default: { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true },
        isDefault: false,
      },
      web: {
        slots: [],
        models: [
          { id: 'gemini-4-neon', label: 'Neon' },
          { id: 'gemini-4-hydrogen', label: 'Hydrogen' },
        ],
      },
      studio: { models: [] },
      magpie: {
        state: 'disconnected', action: 'reconnect', savedModel: 'm', reconnectModel: 'm',
        connected: false, inflight: false, error: '',
      },
    },
  });
  assert.equal(boundUi.scopeLabel, '独立绑定');
  assert.match(boundUi.routeTitle, /全局默认：Web · Neon/);

  const inheritedUi = renderDockUi({
    cascadeDock: {
      cid: 'conv-new',
      enabled: true,
      routeState: {
        mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true, revision: 5,
        session: { id: 'conv-new', bound: false, source: 'default', isDefault: true },
        default: { mode: 'locked', provider: 'web', model: 'gemini-4-neon', search: true },
        isDefault: true,
      },
      web: { slots: [], models: [{ id: 'gemini-4-neon', label: 'Neon' }] },
      studio: { models: [] },
      magpie: {
        state: 'disconnected', action: 'reconnect', savedModel: 'm', reconnectModel: 'm',
        connected: false, inflight: false, error: '',
      },
    },
  });
  assert.equal(inheritedUi.scopeLabel, '继承默认');

  const noSessionUi = renderDockUi({
    cascadeDock: {
      cid: '',
      enabled: true,
      routeState: {
        mode: 'auto', provider: 'web', model: 'gemini-4-neon', search: true, revision: 5,
        session: { id: '', bound: false, source: 'default', isDefault: true },
        default: { mode: 'auto', provider: 'web', model: 'gemini-4-neon', search: true },
        isDefault: true,
      },
      web: { slots: [], models: [{ id: 'gemini-4-neon', label: 'Neon' }] },
      studio: { models: [] },
      magpie: {
        state: 'disconnected', action: 'reconnect', savedModel: 'm', reconnectModel: 'm',
        connected: false, inflight: false, error: '',
      },
    },
  });
  assert.equal(noSessionUi.scopeLabel, '全局默认');
  assert.match(noSessionUi.routeTitle, /未进入具体会话：模型操作将更新全局默认/);

  const calls = [];
  const toasts = [];
  const setDefaultButton = fakeElement({ 'data-wc-act': 'set-default' });
  const actions = extractBindActions(dockUiSource(), {
    wc: { cid: 'conv-ui' },
    routeState: { revision: 5 },
    invokeSidecarAsync(payload) {
      calls.push(payload);
      return Promise.resolve({ ok: true, alreadyDefault: true, message: '已是默认' });
    },
    showToast(message) {
      toasts.push(message);
    },
  });
  actions.bindCascadeDockActions(fakeRoot([setDefaultButton]));
  setDefaultButton.onclick({ stopPropagation() {} });
  await Promise.resolve();
  assert.deepEqual(calls, [{
    action: 'cascadeSetDefault',
    revision: 5,
    cid: 'conv-ui',
    provider: null,
    model: undefined,
  }]);
  assert.deepEqual(toasts, ['已是默认']);

  const noSessionCalls = [];
  const noSessionToasts = [];
  const modelButton = fakeElement({
    'data-wc-act': 'select-model',
    'data-wc-provider': 'web',
    'data-wc-model': 'gemini-4-hydrogen',
  });
  const noSessionActions = extractBindActions(dockUiSource(), {
    wc: {},
    routeState: { revision: 7 },
    invokeSidecarAsync(payload) {
      noSessionCalls.push(payload);
      return Promise.resolve({ ok: true });
    },
    showToast(message) {
      noSessionToasts.push(message);
    },
  });
  noSessionActions.bindCascadeDockActions(fakeRoot([modelButton]));
  modelButton.onclick({ stopPropagation() {} });
  await Promise.resolve();
  assert.equal(Object.hasOwn(noSessionCalls[0], 'cid'), false);
  assert.equal(noSessionCalls[0].action, 'cascadeSelectModel');
  assert.deepEqual(noSessionToasts, ['当前未进入具体会话，已更新全局默认']);

  const disabledButton = fakeElement({ 'data-wc-act': 'set-default' }, { disabled: true });
  const disabledCalls = [];
  const disabledActions = extractBindActions(dockUiSource(), {
    wc: { cid: 'conv-ui' },
    invokeSidecarAsync(payload) {
      disabledCalls.push(payload);
      return Promise.resolve({ ok: true });
    },
  });
  disabledActions.bindCascadeDockActions(fakeRoot([disabledButton]));
  disabledButton.onclick({ stopPropagation() {} });
  assert.equal(disabledCalls.length, 0);
  console.log('PASS session routing: legacy flat inheritance, per-session binding, set-default, UI scope and LRU pruning');
}

export async function runBeautifyFeatureTests() {
  await testWebCollapseAndNativeSelection();
  testAppliedJsonAndExecutableDiscovery();
  testMagpieToggle();
  testPatchMarkers();
  testPatchUpgradeAnchors();
  testUtf8PatchSources();
  await testSessionRoutingAndLegacyCompat();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runBeautifyFeatureTests();
}
