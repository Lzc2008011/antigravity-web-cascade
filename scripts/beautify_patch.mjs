#!/usr/bin/env node
// Incremental anchor-verified patcher for Antigravity Beautify (native-ui + cascade dock).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DOCK_UI_REVISION = '未进入具体会话';
const DOCK_SERVER_REVISION = 'cascadeSetDefault';

const DOCK_STATE_DECLS = [
  ["let wcStudioCollapsed", "  let wcStudioCollapsed = (()=>{try{return localStorage.getItem('wc.studio.collapsed')!=='false'}catch{return true}})();"],
  ["let wcWebCollapsed", "  let wcWebCollapsed = (()=>{try{return localStorage.getItem('wc.web.collapsed')!=='false'}catch{return true}})();"],
  ["let wcMagpieConfirmation", "  let wcMagpieConfirmation = '';"],
  ["let wcMagpieBusy", "  let wcMagpieBusy = false;"],
];

export const DOCK_COLLAPSED_STATE = DOCK_STATE_DECLS.map(([, line]) => line).join('\n');

export const DEFAULT_HUB_DIR = resolve(
  process.env.USERPROFILE || homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-beautify',
  'sidecars',
  'beautify_hub',
);

export const DEFAULT_BACKUP_ROOT = resolve(
  process.env.USERPROFILE || homedir(),
  '.gemini',
  'config',
  'backups',
);

export function resolveDefaultPatchDir() {
  const candidates = [
    join(__dirname, 'patches'),
    join(__dirname, '..', 'patches'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'native-ui.js')) && existsSync(join(dir, 'dock-source.js'))) {
      return dir;
    }
  }
  return candidates[0];
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function timestampId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    '-' +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
}

function replaceOnce(source, anchor, replacement, label) {
  const parts = source.split(anchor);
  if (parts.length !== 2) {
    throw new Error(`anchor mismatch [${label}]: expected 1 match, found ${parts.length - 1}`);
  }
  return source.replace(anchor, () => replacement);
}

function stageAndVerifyMjs(targetPath, content, label) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.mjs`;
  writeFileSync(tmpPath, content, 'utf8');
  const chk = spawnSync(process.execPath, ['--check', tmpPath], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (chk.status !== 0) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    const detail = (chk.stderr || chk.stdout || `exit ${chk.status}`).trim().slice(0, 300);
    throw new Error(`syntax check failed [${label}]: ${detail}`);
  }
  return tmpPath;
}

function acquireLock(lockPath, staleMs = 30000) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', encoding: 'utf8' });
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

export function inspectBeautifyFiles(hubDir = DEFAULT_HUB_DIR) {
  const injectorPath = join(hubDir, 'injector.mjs');
  const serverPath = join(hubDir, 'server.mjs');
  if (!existsSync(injectorPath) || !existsSync(serverPath)) {
    return {
      status: 'missing_files',
      hubDir,
      injectorPath,
      serverPath,
      injectorExists: existsSync(injectorPath),
      serverExists: existsSync(serverPath),
      layers: { nativeUi: false, dockInjector: false, dockServer: false },
    };
  }
  const inj = readFileSync(injectorPath, 'utf8');
  const srv = readFileSync(serverPath, 'utf8');
  const nativeUi =
    inj.includes('disposeCascade();') &&
    /const\s+disposeCascade\s*=\s*\(\(\)\s*=>\s*\{/.test(inj);
  const dockInjector =
    inj.includes('${cascadeRows}') &&
    inj.includes('${wcMini}') &&
    inj.includes('data-wc-act="select-model"') &&
    inj.includes('data-wc-act="toggle-studio"') &&
    inj.includes('data-wc-act="toggle-web"') &&
    inj.includes('data-wc-act="magpie-toggle"') &&
    inj.includes('data-wc-act="set-default"') &&
    inj.includes('wc-set-default') &&
    inj.includes('wc-scope') &&
    inj.includes('wc-native-direct') &&
    inj.includes('wcWebBody') &&
    inj.includes('let wcWebCollapsed') &&
    inj.includes('let wcMagpieConfirmation') &&
    inj.includes('let wcMagpieBusy') &&
    inj.includes('data-wc-proxy-countdown') &&
    inj.includes(DOCK_UI_REVISION) &&
    !inj.includes('data-wc-act="reset-proxy"') &&
    inj.includes('bindCascadeDockActions(shadow);');
  const dockServer =
    srv.includes('cascadeDock: await cascadeDockSnapshot(cleanCid),') &&
    /(?:const|function)\s+cascadeDockSnapshot\b/.test(srv) &&
    srv.includes('cascadeDockHandleInvoke(payload, () =>') &&
    srv.includes('cascadeSelectModel') &&
    srv.includes('cascadeSetDefault') &&
    srv.includes('setAsDefault') &&
    srv.includes('writeSessionRoute') &&
    srv.includes('cascadeMagpieToggle') &&
    srv.includes('cascadeSpawnSync') &&
    srv.includes('magpieStatus(now)') &&
    srv.includes('CloseMainWindow') &&
    srv.includes('execPath') &&
    srv.includes(DOCK_SERVER_REVISION) &&
    !srv.includes('/api/cascade/reset-proxy');
  const allPatched = nativeUi && dockInjector && dockServer;
  return {
    status: allPatched ? 'already_patched' : 'needs_patch',
    hubDir,
    injectorPath,
    serverPath,
    layers: { nativeUi, dockInjector, dockServer },
  };
}

function patchInjectorNativeUi(source, nativeUiCode) {
  const hasDispose = source.includes('disposeCascade();');
  const hasRuntime = /const\s+disposeCascade\s*=\s*\(\(\)\s*=>\s*\{/.test(source);
  if (hasDispose && hasRuntime) {
    return { content: source, changed: false };
  }
  if (hasDispose !== hasRuntime) {
    throw new Error('partial native-ui patch detected in injector.mjs');
  }
  let out = source;
  const eol1 = out.includes('if (i18nRaf) cancelAnimationFrame(i18nRaf);\r\n') ? '\r\n' : '\n';
  const anchorDispose = `      if (i18nRaf) cancelAnimationFrame(i18nRaf);${eol1}`;
  out = replaceOnce(
    out,
    anchorDispose,
    `${anchorDispose}      disposeCascade();\n`,
    'injector.native-ui.dispose',
  );

  const runtimeRe = /(delete globalThis\.__agyBeautifyRuntime;\r?\n    \},\r?\n  \};)(\r?\n\r?\n)(  globalThis\.__agyBeautifyRuntime = api;)/g;
  const matches = [...out.matchAll(runtimeRe)];
  if (matches.length !== 1) {
    throw new Error(`anchor mismatch [injector.native-ui.runtime]: expected 1 match, found ${matches.length}`);
  }
  const sepBefore = matches[0][2];
  const sepAfter = '\n';
  out = out.replace(runtimeRe, (_, before, _mid, after) => `${before}${sepBefore}${nativeUiCode}${sepAfter}${after}`);
  return { content: out, changed: true };
}

function ensureDockState(source) {
  let out = source;
  if (out.includes('  let wcStudioCollapsed = true;')) {
    out = replaceOnce(
      out,
      '  let wcStudioCollapsed = true;',
      DOCK_STATE_DECLS[0][1],
      'injector.dock.collapsed-state-legacy',
    );
  }
  const missing = DOCK_STATE_DECLS.filter(([token]) => !out.includes(token)).map(([, line]) => line);
  if (!missing.length) return out;
  if (out.includes('  let lastDockSig =')) {
    return replaceOnce(
      out,
      '  let lastDockSig =',
      `${missing.join('\n')}\n  let lastDockSig =`,
      'injector.dock.state-upgrade',
    );
  }
  if (out.includes('  let wcProxyTimer = 0;')) {
    return replaceOnce(
      out,
      '  let wcProxyTimer = 0;',
      `${missing.join('\n')}\n  let wcProxyTimer = 0;`,
      'injector.dock.state-upgrade',
    );
  }
  throw new Error('anchor mismatch [injector.dock.state-upgrade]: missing dock state anchor');
}

function renderDockStyle(dockStyle) {
  return dockStyle
    .replaceAll('WC_SUB', '${textSub}')
    .replaceAll('WC_FG', "${dark ? '#71e3bd' : '#12654d'}")
    .replaceAll('WC_FILL', "${dark ? 'rgba(60,190,145,.14)' : 'rgba(21,116,82,.085)'}")
    .replaceAll('WC_WARN', "${dark ? '#f7c379' : '#9b570f'}");
}

function replaceDockStyle(source, css, label) {
  const styleRe = /        \.dock \{ --wc-color:[\s\S]*?(?=        \.q-row \{ margin-top: 5px; \})/g;
  const matches = [...source.matchAll(styleRe)];
  if (matches.length !== 1) {
    throw new Error(`anchor mismatch [${label}]: expected 1 match, found ${matches.length}`);
  }
  return source.replace(styleRe, () => `${css}\n        `);
}

function patchInjectorDock(source, dockUi, dockStyle, dockMarkup) {
  const hasRows = source.includes('${cascadeRows}');
  const hasMini = source.includes('${wcMini}');
  const hasV2 = source.includes('data-wc-act="select-model"') && source.includes('bindCascadeDockActions(shadow);');
  const css = renderDockStyle(dockStyle);
  if (hasRows && hasMini) {
    if (!hasV2) {
      throw new Error('legacy dock patch detected in injector.mjs; restore the clean upstream baseline before applying v2');
    }
    if (!source.includes('data-wc-act="toggle-studio"')) {
      throw new Error('older dock detected; restore the clean Beautify baseline before applying the collapsible dock');
    }
    if (!source.includes('data-wc-proxy-countdown')) {
      throw new Error('older dock detected; restore the clean Beautify baseline before applying proxy cooldown controls');
    }
    const currentUi = source.includes(DOCK_UI_REVISION) &&
      source.includes('data-wc-act="toggle-web"') &&
      source.includes('wc-set-default') &&
      source.includes('wc-scope') &&
      source.includes('wc-native-direct') &&
      source.includes('let wcWebCollapsed') &&
      source.includes('let wcMagpieConfirmation') &&
      source.includes('let wcMagpieBusy');
    if (currentUi && !source.includes('data-wc-act="reset-proxy"')) {
      return { content: source, changed: false };
    }
    let upgraded = ensureDockState(source);
    upgraded = replaceDockStyle(upgraded, css, 'injector.dock.upgrade-css');
    const withUi = replaceOnce(upgraded,
      /    const wc=telemetry\?\.cascadeDock\|\|\{\};[\s\S]*?(?=    const soonestReset = pickPrimaryReset\(quotas\);)/g,
      dockUi + '\n', 'injector.dock.upgrade-ui');
    return { content: replaceOnce(withUi,
      /    const wcProxyRemainingSec=\(proxyStatus,now=Date\.now\(\)\)=>\{[\s\S]*?(?=    shadow\.innerHTML =)/g,
      dockMarkup + '\n', 'injector.dock.upgrade-markup'), changed: true };
  }
  if (hasRows !== hasMini) {
    throw new Error('partial dock patch detected in injector.mjs');
  }
  // Keep the disclosure local to this runtime, outside the polling render.
  let i = replaceOnce(
    source,
    '  let lastDockSig =',
    `${DOCK_COLLAPSED_STATE}\n  let wcProxyTimer = 0;\n  let lastDockSig =`,
    'injector.dock.state',
  );
  const markEol = i.includes('pickPrimaryReset(quotas);\r\n    const resetCompact') ? '\r\n' : '\n';
  const mark = `    const soonestReset = pickPrimaryReset(quotas);${markEol}    const resetCompact`;
  i = replaceOnce(i, mark, `${dockUi}\n${mark}`, 'injector.dock.ui');
  i = replaceOnce(
    i,
    ':${winSig}:${resetCompact}',
    ':${winSig}:${resetCompact}:${studioSummary}:${JSON.stringify(wc)}:${JSON.stringify(wc.routeState||{})}:${JSON.stringify(wc.probe||{})}',
    'injector.dock.sig',
  );
  i = replaceOnce(
    i,
    '        .q-row { margin-top: 5px; }',
    `${css}\n        .q-row { margin-top: 5px; }`,
    'injector.dock.css',
  );
  i = replaceOnce(
    i,
    '点击展开配额重置、生成速率与状态卡片',
    '${routeTitle}',
    'injector.dock.title',
  );
  i = replaceOnce(
    i,
    'class="mini-rst" id="dkMiniExp"',
    'class="mini-rst${wcMiniAlert ? \' wc-mini-alert\' : \'\'}" id="dkMiniExp"',
    'injector.dock.mini-alert',
  );

  const mini = i.indexOf('id="dkMiniExp"');
  if (mini < 0) throw new Error('anchor mismatch [injector.dock.mini-id]');
  const mi = i.indexOf('${resetCompact ?', mini);
  const mj = mi >= 0 ? i.indexOf('</button>', mi) : -1;
  if (mi < 0 || mj < 0 || mj - mi > 130) {
    throw new Error('anchor mismatch [injector.dock.mini-slot]');
  }
  i = i.slice(0, mi) + '${wcMini}\n            ' + i.slice(mj);

  const marker = '    const poolTabsHtml = quotaGroups.length > 1';
  const markerIdx = i.indexOf(marker);
  if (markerIdx < 0) throw new Error('anchor mismatch [injector.dock.tabs-marker]');
  const stop = i.indexOf('    shadow.innerHTML =', markerIdx);
  if (stop < 0) throw new Error('anchor mismatch [injector.dock.shadow-innerHTML]');
  i = i.slice(0, stop) + dockMarkup + '\n' + i.slice(stop);

  const q = i.indexOf('            <span>配额重置</span>', stop);
  if (q < 0) throw new Error('anchor mismatch [injector.dock.quota-header]');
  const head = i.lastIndexOf('        <div class="hd">', q);
  const end = i.indexOf('        ${qRowsHtml}', q);
  if (head < stop || end < 0 || end - head > 1100) {
    throw new Error('anchor mismatch [injector.dock.quota-block]');
  }
  i = i.slice(0, head) + '        ${cascadeRows}\n' + i.slice(end);

  i = replaceOnce(i, '<span>输出速率</span>', '<span>原生速率</span>', 'injector.dock.rate-label');
  const ctxRe = /<span>上下文<\/span>(?=\s+<span class="pct-val")/g;
  const ctxMatches = [...i.matchAll(ctxRe)];
  if (ctxMatches.length !== 1) {
    throw new Error(`anchor mismatch [injector.dock.context-label]: found ${ctxMatches.length}`);
  }
  i = i.replace(ctxRe, '<span>原生上下文</span>');
  i = replaceOnce(i, '最近回复输出速率：', '最近原生回复输出速率：', 'injector.dock.rate-desc');

  const tabLoop = i.indexOf("for (const tabBtn of shadow.querySelectorAll('.q-tab[data-pidx]'))");
  const afterTabs = tabLoop >= 0 ? i.indexOf("    const rng = shadow.getElementById('dkRng');", tabLoop) : -1;
  if (tabLoop < 0 || afterTabs < 0 || afterTabs - tabLoop > 800) {
    throw new Error('anchor mismatch [injector.dock.action-bindings]');
  }
  i = i.slice(0, afterTabs) + '    bindCascadeDockActions(shadow);\n    syncCascadeProxyCountdown(shadow);\n' + i.slice(afterTabs);

  return { content: i, changed: true };
}

const DOCK_SERVER_IMPORTS = [
  "import { spawn as cascadeSpawn, spawnSync as cascadeSpawnSync } from 'node:child_process';",
  "import { existsSync as cascadeExistsSync, writeFileSync as cascadeWriteFileSync } from 'node:fs';",
  "import { pathToFileURL as cascadeFileURL } from 'node:url';",
];

function addDockServerImports(source) {
  const missing = DOCK_SERVER_IMPORTS.filter((line) => !source.includes(line));
  return missing.length ? `${missing.join('\n')}\n${source}` : source;
}

function ensureCascadeImportHelper(source) {
  const withImports = addDockServerImports(source);
  if (withImports.includes('const cascadeImport =')) return withImports;
  return replaceOnce(
    withImports,
    '// Cascade dock',
    'const cascadeImport = (file) => import(cascadeFileURL(file).href);\n// Cascade dock',
    'server.dock.import-helper',
  );
}

function patchServerDock(source, dockSourceCode) {
  const hasSnapshotCall = source.includes('cascadeDock: await cascadeDockSnapshot(cleanCid),');
  const hasSnapshotFn = /(?:const|function)\s+cascadeDockSnapshot\b/.test(source);
  const hasIpc = source.includes('cascadeDockHandleInvoke(payload, () =>');
  const hasProxyApi = source.includes('/api/cascade/reset-proxy') && source.includes('cascadeResetProxy');
  const dockRuntime = 'const cascadeImport = (file) => import(cascadeFileURL(file).href);\n' + dockSourceCode;
  if (hasSnapshotCall && hasSnapshotFn) {
    if (hasIpc && source.includes('probeLockedRoute') && !source.includes('/api/cascade/reset-proxy')) {
      if (source.includes(DOCK_SERVER_REVISION) &&
          source.includes('CloseMainWindow') &&
          source.includes('execPath') &&
          source.includes('writeSessionRoute') &&
          source.includes('setAsDefault') &&
          DOCK_SERVER_IMPORTS.every((line) => source.includes(line))) {
        return { content: source, changed: false };
      }
      return { content: replaceOnce(ensureCascadeImportHelper(source),
        /\/\/ Cascade dock P0-B: route changes are local and probes are explicit\.\r?\nconst cascadeDockRuntime = [\s\S]*?(?=function startSelfReloadWatcher\()/g,
        dockSourceCode + '\n', 'server.dock.refresh-runtime'), changed: true };
    }
    if (!hasIpc || !hasProxyApi) {
      throw new Error('unknown dock patch in server.mjs; restore the clean upstream baseline before applying P0-B');
    }
    const runtime = replaceOnce(ensureCascadeImportHelper(source),
      /\/\/ Cascade dock\. Read only local model, quota, route, and event caches\.\r?\nconst cascadeDockRuntime = [\s\S]*?(?=function startSelfReloadWatcher\()/g,
      dockSourceCode + '\n', 'server.dock.upgrade-runtime');
    return { content: replaceOnce(runtime,
      "    app.api('/api/cascade/reset-proxy', async () => await cascadeDockRuntime.resetProxy(), 'POST');",
      '', 'server.dock.remove-reset-api'), changed: true };
  }
  if (hasSnapshotCall !== hasSnapshotFn) {
    throw new Error('partial dock patch detected in server.mjs');
  }
  if ((source.includes('cascadeDock: cascadeDockSnapshot(cleanCid),') || source.includes('cascadeDockHandleInvoke')) && !hasProxyApi) {
    throw new Error('older dock patch detected in server.mjs; restore the clean upstream baseline before applying proxy cooldown controls');
  }
  let s = source;
  if (!s.includes('openSync as cascadeOpen')) {
    s = "import { openSync as cascadeOpen, closeSync as cascadeClose, readSync as cascadeRead } from 'node:fs';\n" + s;
  }
  s = addDockServerImports(s);
  s = replaceOnce(
    s,
    'function startSelfReloadWatcher(',
    `${dockRuntime}\nfunction startSelfReloadWatcher(`,
    'server.dock.source',
  );
  s = replaceOnce(
    s,
    '  // Modular Onboarding Wizard & Conflict Detector Actions',
    "  const cascadeInvokeResult = cascadeDockHandleInvoke(payload, () => { void injectorRef?.tick(); });\n  if (cascadeInvokeResult) return cascadeInvokeResult;\n\n  // Modular Onboarding Wizard & Conflict Detector Actions",
    'server.dock.ipc',
  );
  s = replaceOnce(
    s,
    'context: telemetryEngine.getConversationMetrics(cleanCid),',
    'context: telemetryEngine.getConversationMetrics(cleanCid),\n        cascadeDock: await cascadeDockSnapshot(cleanCid),',
    'server.dock.payload',
  );
  s = replaceOnce(
    s,
    '    const script = createSidebarScript();',
    "    const script = createSidebarScript();\n\n    app.api('/api/cascade/status', async () => ({\n      ok: true,\n      proxyStatus: await cascadeDockRuntime.proxyStatus(),\n    }), 'GET');",
    'server.proxy.api',
  );
  return { content: s, changed: true };
}

export function applyBeautifyPatch(options = {}) {
  const hubDir = resolve(options.hubDir || DEFAULT_HUB_DIR);
  const patchDir = resolve(options.patchDir || resolveDefaultPatchDir());
  const backupRoot = resolve(options.backupRoot || DEFAULT_BACKUP_ROOT);
  const backupPrefix = options.backupPrefix || 'beautify-patch';
  const dryRun = Boolean(options.dryRun);

  const info = inspectBeautifyFiles(hubDir);
  if (info.status === 'missing_files') {
    return { status: 'missing_files', changed: false, hubDir };
  }
  if (info.status === 'already_patched') {
    return { status: 'already_patched', changed: false, hubDir, layers: info.layers };
  }

  const requiredPatches = [
    'native-ui.js',
    'dock-source.js',
    'dock-ui.js',
    'dock-style.css',
    'dock-markup.js',
  ];
  for (const name of requiredPatches) {
    if (!existsSync(join(patchDir, name))) {
      return { status: 'missing_patches', changed: false, reason: `missing patch file: ${name}` };
    }
  }

  const nativeUiCode = readFileSync(join(patchDir, 'native-ui.js'), 'utf8');
  const dockSourceCode = readFileSync(join(patchDir, 'dock-source.js'), 'utf8');
  const dockUiCode = readFileSync(join(patchDir, 'dock-ui.js'), 'utf8');
  const dockStyleCode = readFileSync(join(patchDir, 'dock-style.css'), 'utf8');
  const dockMarkupCode = readFileSync(join(patchDir, 'dock-markup.js'), 'utf8');

  const origInj = readFileSync(info.injectorPath, 'utf8');
  const origSrv = readFileSync(info.serverPath, 'utf8');

  let nextInj = origInj;
  let injChanged = false;
  let nextSrv = origSrv;
  let srvChanged = false;

  try {
    const r1 = patchInjectorNativeUi(nextInj, nativeUiCode);
    nextInj = r1.content;
    injChanged = injChanged || r1.changed;

    const r2 = patchInjectorDock(nextInj, dockUiCode, dockStyleCode, dockMarkupCode);
    nextInj = r2.content;
    injChanged = injChanged || r2.changed;

    const r3 = patchServerDock(nextSrv, dockSourceCode);
    nextSrv = r3.content;
    srvChanged = srvChanged || r3.changed;
  } catch (err) {
    return {
      status: 'incompatible',
      changed: false,
      hubDir,
      reason: err?.message || String(err),
    };
  }

  if (!injChanged && !srvChanged) {
    return { status: 'already_patched', changed: false, hubDir };
  }

  if (dryRun) {
    return {
      status: 'would_patch',
      changed: true,
      hubDir,
      files: [
        ...(injChanged ? ['injector.mjs'] : []),
        ...(srvChanged ? ['server.mjs'] : []),
      ],
    };
  }

  const lockPath = join(backupRoot, '.beautify-patch.lock');
  if (!acquireLock(lockPath)) {
    return { status: 'busy', changed: false, hubDir };
  }

  try {
    // Re-check after acquiring lock in case another process finished patching.
    const recheck = inspectBeautifyFiles(hubDir);
    if (recheck.status === 'already_patched') {
      return { status: 'already_patched', changed: false, hubDir, layers: recheck.layers };
    }

    const staged = [];
    try {
      if (injChanged) staged.push({ tmp: stageAndVerifyMjs(info.injectorPath, nextInj, 'injector.mjs'), target: info.injectorPath });
      if (srvChanged) staged.push({ tmp: stageAndVerifyMjs(info.serverPath, nextSrv, 'server.mjs'), target: info.serverPath });
    } catch (err) {
      for (const s of staged) {
        try { rmSync(s.tmp, { force: true }); } catch {}
      }
      return {
        status: 'incompatible',
        changed: false,
        hubDir,
        reason: err?.message || String(err),
      };
    }

    const backupDir = options.backupDir
      ? resolve(options.backupDir)
      : join(backupRoot, `${backupPrefix}-${timestampId()}`);
    mkdirSync(backupDir, { recursive: true });

    const backedUp = [];
    if (injChanged) {
      const bInj = join(backupDir, 'injector.mjs');
      copyFileSync(info.injectorPath, bInj);
      backedUp.push({
        name: 'injector.mjs',
        target: info.injectorPath,
        backup: 'injector.mjs',
        beforeSha256: sha256Text(origInj),
        afterSha256: sha256Text(nextInj),
      });
    }
    if (srvChanged) {
      const bSrv = join(backupDir, 'server.mjs');
      copyFileSync(info.serverPath, bSrv);
      backedUp.push({
        name: 'server.mjs',
        target: info.serverPath,
        backup: 'server.mjs',
        beforeSha256: sha256Text(origSrv),
        afterSha256: sha256Text(nextSrv),
      });
    }

    writeFileSync(
      join(backupDir, 'beautify-manifest.json'),
      JSON.stringify(
        {
          createdAt: new Date().toISOString(),
          hubDir,
          patchDir,
          files: backedUp,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    try {
      for (const s of staged) {
        renameSync(s.tmp, s.target);
      }
    } finally {
      for (const s of staged) {
        if (existsSync(s.tmp)) {
          try { rmSync(s.tmp, { force: true }); } catch {}
        }
      }
    }

    return {
      status: 'patched',
      changed: true,
      hubDir,
      backupDir,
      files: backedUp.map((x) => x.name),
    };
  } finally {
    try { rmSync(lockPath, { force: true }); } catch {}
  }
}

export function rollbackBeautifyPatch(backupDir, hubDirOverride) {
  const resolvedBackup = resolve(backupDir);
  const manifestPath = join(resolvedBackup, 'beautify-manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`beautify-manifest.json not found in ${resolvedBackup}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const restored = [];
  for (const item of manifest.files || []) {
    const src = join(resolvedBackup, item.backup);
    const dst = hubDirOverride ? join(resolve(hubDirOverride), item.name) : item.target;
    if (!existsSync(src)) {
      throw new Error(`missing backup file: ${src}`);
    }
    copyFileSync(src, dst);
    restored.push(dst);
  }
  return { status: 'rolled_back', backupDir: resolvedBackup, restored };
}

function parseArgs(argv) {
  const opts = { cmd: 'check' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '--status') opts.cmd = 'check';
    else if (a === '--apply') opts.cmd = 'apply';
    else if (a === '--rollback') opts.cmd = 'rollback';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--hub-dir') opts.hubDir = argv[++i];
    else if (a === '--patch-dir') opts.patchDir = argv[++i];
    else if (a === '--backup-root') opts.backupRoot = argv[++i];
    else if (a === '--backup-dir') opts.backupDir = argv[++i];
    else if (a === '--from') opts.from = argv[++i];
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    let result;
    if (opts.cmd === 'check') {
      result = inspectBeautifyFiles(opts.hubDir || DEFAULT_HUB_DIR);
    } else if (opts.cmd === 'apply') {
      result = applyBeautifyPatch(opts);
    } else if (opts.cmd === 'rollback') {
      if (!opts.from) throw new Error('--from <backupDir> is required');
      result = rollbackBeautifyPatch(opts.from, opts.hubDir);
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result?.status === 'incompatible' || result?.status === 'missing_patches') {
      process.exitCode = 2;
    } else if (result?.status === 'missing_files') {
      process.exitCode = 3;
    }
  } catch (err) {
    process.stderr.write(`[beautify_patch] ERROR: ${err?.message || err}\n`);
    process.exitCode = 1;
  }
}
