#!/usr/bin/env node
// AC-SEC-02：Capabilities 最小权限与 CSP 的**完整白名单**审计（M7 D-68；P0-07 收窄）。
// 不是只 grep 几个 denylist：任何未列出的 permission 或 CSP 指令都算失败。
// 2026-12-30（P0-07）：旧版把 opener:default / core:default 放进白名单，导致门禁绿而 AC-SEC-02 未闭合；
// 现在白名单精确匹配最小集合，并自带反向自检（缺/多权限、opener 回归、CSP 漂移、WebView2 flags 缺失都必须被抓住）。
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CAP_PATH = path.join(ROOT, 'src-tauri/capabilities/default.json');
const CONF_PATH = path.join(ROOT, 'src-tauri/tauri.conf.json');

// 逐项核对后的最小白名单（SEC-05 / AC-SEC-02）：新增任何权限都要先经过安全复审。
// 前端实际只用到：@tauri-apps/api/event（listen/unlisten）、getCurrentWebview（metadata + listen，见 webview.js）、
// dialog open、window destroy（关窗刷盘，P1-06）与自定义 command 的 invoke。
// 因此不要 core:default（夹带 devtools toggle 等）、core:window:default、core:webview:default、core:path:default，
// 更不要 opener:*：本地文件「在文件管理器中显示 / 打开附件」都由 Rust 侧自定义 Command 调 opener 插件实现。
export const ALLOWED_PRIMITIVES = [
  'core:event:default',
  'core:window:allow-destroy',
  'dialog:allow-open',
  'process:allow-restart',
];
export const ALLOWED_SHELL_URLS = ['https://**', 'mailto:**'];
// AC-SEC-03：M7 真机 600s 探针证明 WebView2 登录组件会绕过 CDP/代理；四个 flag 缺一不可。
export const REQUIRED_WEBVIEW2_FLAGS = [
  'msOneAuthWAM',
  'msLazyLoadOneAuthInWebView',
  'msLoadOneAuthInBackground',
  'msForceOneAuthWAM',
];
// 2026-12-31 AC-SEC-03 复测（proxy 捕获）：WebView2 后台仍会向 config.edge.skype.com（Edge 实验配置）与
// edge.microsoft.com（组件更新）发起 CONNECT；这两个 Chromium 开关缺一不可（与 rawtonic PR #926 同口径）。
export const REQUIRED_BACKGROUND_SWITCHES = ['--disable-background-networking', '--disable-component-update'];
// 前端只能 import 这些 @tauri-apps 包（白名单）；任何新插件都要先过能力复审。
// 注意：@tauri-apps/api/window 只为关窗刷盘（getCurrentWindow().onCloseRequested + destroy）放行。
export const ALLOWED_TAURI_IMPORTS = [
  '@tauri-apps/api/core',
  '@tauri-apps/api/event',
  '@tauri-apps/api/webview',
  '@tauri-apps/api/window',
  '@tauri-apps/plugin-dialog',
];
// 与白名单**双重**拦截：即便有人误把某权限加进白名单，命中这里仍然失败（自检会验证 opener 回归）。
const FORBIDDEN_PERMISSIONS = [
  [/fs:allow-/, 'fs:allow-*（前端不得直接读写文件，AC-01）'],
  [/shell:allow-execute/, 'shell:allow-execute（等同 RCE 面）'],
  [/shell:allow-spawn/, 'shell:allow-spawn（等同 RCE 面）'],
  [/process:allow-exit/, 'process:allow-exit（只保留 restart）'],
  [/http:/, 'http:* / fetch'],
  [/core:webview:allow-create-webview-window/, '多窗口创建'],
  [/notification:/, '系统通知'],
  [/opener:/, 'opener 权限（AC-SEC-02：本地文件只在 Rust 侧调用 opener）'],
  [/core:default/, 'core:default（会夹带 webview/window/path 等默认能力）'],
  [/core:window:default/, 'core:window:default（夹带查询/最大化等未使用能力）'],
  [/core:webview:default/, 'core:webview:default（夹带 allow-internal-toggle-devtools）'],
  [/core:path:default/, 'core:path:default（前端不直接用 path API）'],
];

const EXPECTED_CSP = {
  'default-src': "'self'",
  'script-src': "'self'",
  'style-src': "'self' 'unsafe-inline'",
  'img-src': "'self' asset: http://asset.localhost https://asset.localhost",
  'font-src': "'self'",
  'media-src': "'self' asset: http://asset.localhost https://asset.localhost",
  'connect-src': "'self' ipc: http://ipc.localhost",
  'object-src': "'none'",
  'base-uri': "'self'",
  'form-action': "'none'",
  'frame-ancestors': "'none'",
};

export function auditCapabilities(cap, opts = {}) {
  const allowedPrimitives = opts.allowedPrimitives ?? ALLOWED_PRIMITIVES;
  if (cap === null || typeof cap !== 'object' || Array.isArray(cap)) return ['capabilities 不是 JSON 对象'];
  const failures = [];
  if (cap.identifier !== 'default') failures.push('capability identifier 必须为 default，实得 ' + String(cap.identifier));
  if (JSON.stringify(cap.windows) !== JSON.stringify(['main'])) failures.push('capability windows 必须且只能是 ["main"]，实得 ' + JSON.stringify(cap.windows));
  if (!Array.isArray(cap.permissions)) return [...failures, 'capabilities.permissions 必须是数组'];
  const permissions = cap.permissions;
  const primitives = permissions.filter((p) => typeof p === 'string').sort();
  const objects = permissions.filter((p) => typeof p === 'object' && p !== null);
  const allowedSorted = [...allowedPrimitives].sort();
  for (const p of primitives) if (!allowedSorted.includes(p)) failures.push('未在白名单的权限：' + p);
  for (const p of allowedSorted) if (!primitives.includes(p)) failures.push('缺少必需权限：' + p);
  // 显式兜底：即使白名单被误放宽，opener 回归也必须失败（AC-SEC-02 的核心回归点）。
  for (const p of primitives) if (/^opener:/.test(p)) failures.push('禁止权限：opener 回归（' + p + '）；AC-SEC-02 不向前端授予 opener');
  const all = JSON.stringify(permissions);
  for (const [re, label] of FORBIDDEN_PERMISSIONS) {
    if (re.test(all)) failures.push('命中禁止权限：' + label + '（' + re + '）');
  }
  if (objects.length !== 1 || objects[0].identifier !== 'shell:allow-open') {
    const got = objects.map((o) => String(o?.identifier)).join(', ') || '无';
    failures.push('只允许一个对象权限声明 shell:allow-open，实得：' + got);
  } else {
    const obj = objects[0];
    const extraKeys = Object.keys(obj).filter((k) => k !== 'identifier' && k !== 'allow');
    if (extraKeys.length) failures.push('shell:allow-open 声明含未知字段：' + extraKeys.join(','));
    const urls = Array.isArray(obj.allow) ? obj.allow.map((a) => a?.url) : [];
    const want = [...ALLOWED_SHELL_URLS].sort();
    const got = [...urls].sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures.push('shell:allow-open URL 白名单必须且只能是 ' + JSON.stringify(want) + '，实得：' + JSON.stringify(got));
    }
  }
  return failures;
}

export function auditCsp(conf) {
  const failures = [];
  const csp = conf?.app?.security?.csp ?? {};
  for (const [key, value] of Object.entries(EXPECTED_CSP)) {
    if (csp[key] !== value) failures.push(`CSP ${key} 应为 ${value}，实得 ${csp[key]}`);
  }
  for (const key of Object.keys(csp)) if (!(key in EXPECTED_CSP)) failures.push('CSP 有未在白名单的指令：' + key);
  // 显式兜底：即使期望表被误改，script-src 也不得含 unsafe-inline / unsafe-eval（AC-SEC-02）。
  const scriptSrc = String(csp['script-src'] ?? '');
  if (scriptSrc.includes('unsafe-inline') || scriptSrc.includes('unsafe-eval')) failures.push('CSP script-src 不得含 unsafe-inline / unsafe-eval');
  if (conf?.app?.withGlobalTauri !== false) failures.push('withGlobalTauri 必须为 false');
  if (conf?.app?.security?.dangerousDisableAssetCspModification !== false) failures.push('禁止关闭 asset CSP 自动追加');
  return failures;
}

export function auditWebView2Flags(conf) {
  const failures = [];
  const mainWindow = (conf?.app?.windows ?? []).find((w) => w.label === 'main');
  const browserArgs = String(mainWindow?.additionalBrowserArgs ?? '');
  const disabled = (browserArgs.match(/--disable-features=([^\s]+)/)?.[1] ?? '').split(',').filter(Boolean);
  for (const flag of REQUIRED_WEBVIEW2_FLAGS) {
    if (!disabled.includes(flag)) {
      failures.push('main additionalBrowserArgs 的 --disable-features 必须含 ' + flag + '（AC-SEC-03 / M7）');
    }
  }
  const switches = browserArgs.split(/\s+/).filter(Boolean);
  for (const sw of REQUIRED_BACKGROUND_SWITCHES) {
    if (!switches.includes(sw)) {
      failures.push('main additionalBrowserArgs 必须含 ' + sw + '（AC-SEC-03：WebView2 后台配置/组件更新请求）');
    }
  }
  return failures;
}

// 前端通过 import 才能直调 Tauri 插件；这里锁死 @tauri-apps 包白名单，opener/shell 一出现即失败。
export function auditFrontendUsage(files) {
  const failures = [];
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](@tauri-apps\/[^'"]+)['"]/g;
  for (const { rel, text } of files) {
    for (const match of text.matchAll(re)) {
      const pkg = match[1];
      if (!ALLOWED_TAURI_IMPORTS.includes(pkg)) {
        failures.push('前端 import 了未在白名单的 Tauri 包：' + rel + ' → ' + pkg + '（先过 SEC-05/AC-SEC-02 复审）');
      }
    }
  }
  return failures;
}

// 生成产物 out/capabilities.json 是 Tauri 构建时从源 JSON 序列化出来的；必须与源逐字段一致。
export function auditGeneratedCapabilities(source, generated) {
  const failures = [];
  const g = generated?.default;
  if (!g || typeof g !== 'object') return ['生成的 out/capabilities.json 缺少 default capability'];
  const pick = (c) => JSON.stringify({ identifier: c.identifier, windows: c.windows, permissions: c.permissions });
  if (pick(g) !== pick(source)) {
    failures.push('生成的 out/capabilities.json 与源 capabilities/default.json 不一致（构建产物陈旧或被改动，需重新构建）');
  }
  const all = JSON.stringify(g.permissions ?? []);
  if (/opener:/.test(all)) failures.push('生成产物重新出现 opener 权限');
  for (const [re, label] of FORBIDDEN_PERMISSIONS) {
    if (re.test(all)) failures.push('生成产物命中禁止权限：' + label);
  }
  return failures;
}

async function listSourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listSourceFiles(full)));
    else if (/\.(?:ts|vue|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

async function findGeneratedCapabilities() {
  const out = [];
  for (const profile of ['debug', 'release']) {
    const base = path.join(ROOT, 'target', profile, 'build');
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('knowl-pad-')) continue;
      const file = path.join(base, e.name, 'out', 'capabilities.json');
      let st;
      try {
        st = await stat(file);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      out.push({ file, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

function runSelfTest(cap, conf) {
  const failures = [];
  let total = 0;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const expect = (name, got, wantFail) => {
    total += 1;
    const failed = got.length > 0;
    if (failed !== wantFail) failures.push('自检「' + name + '」：期望' + (wantFail ? '失败' : '通过') + '，实得 ' + (failed ? '失败 ' + JSON.stringify(got) : '通过'));
  };
  expect('合法源配置通过', [...auditCapabilities(cap), ...auditCsp(conf), ...auditWebView2Flags(conf)], false);
  const missing = clone(cap);
  missing.permissions = missing.permissions.filter((p) => p !== 'core:event:default');
  expect('缺权限', auditCapabilities(missing), true);
  const noDestroy = clone(cap);
  noDestroy.permissions = noDestroy.permissions.filter((p) => p !== 'core:window:allow-destroy');
  expect('缺 core:window:allow-destroy', auditCapabilities(noDestroy), true);
  const extra = clone(cap);
  extra.permissions.push('core:webview:default');
  expect('多权限', auditCapabilities(extra), true);
  const legacy = clone(cap);
  legacy.permissions.push('core:default', 'core:window:default');
  expect('core 默认能力夹带', auditCapabilities(legacy), true);
  const opener = clone(cap);
  opener.permissions.push('opener:default');
  expect('opener 回归', auditCapabilities(opener), true);
  expect('opener 即使被误加进白名单也必须失败', auditCapabilities(opener, { allowedPrimitives: [...ALLOWED_PRIMITIVES, 'opener:default'] }), true);
  const shellObject = (c) => c.permissions.find((p) => p && typeof p === 'object' && p.identifier === 'shell:allow-open');
  for (const badUrl of ['http://**', 'file://**', 'https://*', 'mailto:**/evil']) {
    const widened = clone(cap);
    shellObject(widened).allow.push({ url: badUrl });
    expect('shell URL 放宽 ' + badUrl, auditCapabilities(widened), true);
  }
  const shellOnlyHttps = clone(cap);
  shellObject(shellOnlyHttps).allow = [{ url: 'https://**' }];
  expect('shell URL 缺 mailto', auditCapabilities(shellOnlyHttps), true);
  const extraObject = clone(cap);
  extraObject.permissions.push({ identifier: 'opener:allow-open-url', allow: [{ url: 'https://**' }] });
  expect('多余对象权限（opener）', auditCapabilities(extraObject), true);
  const windowsExtra = clone(cap);
  windowsExtra.windows.push('other');
  expect('非 main 窗口', auditCapabilities(windowsExtra), true);

  const cspMissing = clone(conf);
  delete cspMissing.app.security.csp['default-src'];
  expect('CSP 缺指令', auditCsp(cspMissing), true);
  const cspEval = clone(conf);
  cspEval.app.security.csp['script-src'] = "'self' 'unsafe-eval'";
  expect('CSP script-src unsafe-eval', auditCsp(cspEval), true);
  const cspInline = clone(conf);
  cspInline.app.security.csp['script-src'] = "'self' 'unsafe-inline'";
  expect('CSP script-src unsafe-inline', auditCsp(cspInline), true);
  const cspExtra = clone(conf);
  cspExtra.app.security.csp['frame-src'] = "'self'";
  expect('CSP 多指令', auditCsp(cspExtra), true);
  const cspImg = clone(conf);
  cspImg.app.security.csp['img-src'] += ' data:';
  expect('CSP img-src data:', auditCsp(cspImg), true);
  const globalTauri = clone(conf);
  globalTauri.app.withGlobalTauri = true;
  expect('withGlobalTauri=true', auditCsp(globalTauri), true);

  for (const flag of REQUIRED_WEBVIEW2_FLAGS) {
    const stripped = clone(conf);
    const win = stripped.app.windows.find((w) => w.label === 'main');
    win.additionalBrowserArgs = win.additionalBrowserArgs.replace(',' + flag, '').replace(flag + ',', '');
    expect('WebView2 flag 缺失 ' + flag, auditWebView2Flags(stripped), true);
  }
  for (const sw of REQUIRED_BACKGROUND_SWITCHES) {
    const stripped = clone(conf);
    const win = stripped.app.windows.find((w) => w.label === 'main');
    win.additionalBrowserArgs = win.additionalBrowserArgs.replace(' ' + sw, '');
    expect('WebView2 后台开关缺失 ' + sw, auditWebView2Flags(stripped), true);
  }

  const gen = (c) => ({ default: { identifier: c.identifier, description: c.description, local: true, windows: c.windows, permissions: c.permissions } });
  expect('生成产物与源一致', auditGeneratedCapabilities(cap, gen(cap)), false);
  const genOpener = clone(cap);
  genOpener.permissions.push('opener:default');
  expect('生成产物含 opener', auditGeneratedCapabilities(cap, gen(genOpener)), true);
  expect('生成产物缺 default', auditGeneratedCapabilities(cap, {}), true);

  expect('前端允许的 import', auditFrontendUsage([{ rel: 'src/a.ts', text: "import { listen } from '@tauri-apps/api/event';\nimport { getCurrentWindow } from '@tauri-apps/api/window';" }]), false);
  expect('前端直调 opener', auditFrontendUsage([{ rel: 'src/a.ts', text: "import { openUrl } from '@tauri-apps/plugin-opener';" }]), true);
  expect('前端直调 shell', auditFrontendUsage([{ rel: 'src/a.ts', text: "await import('@tauri-apps/plugin-shell');" }]), true);
  return { failures, total, passed: total - failures.length };
}

const cap = JSON.parse(await readFile(CAP_PATH, 'utf8'));
const conf = JSON.parse(await readFile(CONF_PATH, 'utf8'));
const failures = [];
failures.push(...auditCapabilities(cap));
failures.push(...auditCsp(conf));
failures.push(...auditWebView2Flags(conf));

const sourceFiles = await listSourceFiles(path.join(ROOT, 'src'));
const frontendInputs = await Promise.all(sourceFiles.map(async (file) => ({ rel: path.relative(ROOT, file).replaceAll('\\', '/'), text: await readFile(file, 'utf8') })));
failures.push(...auditFrontendUsage(frontendInputs));

// 生成产物审计：只校验比源 capabilities 更新的构建产物（陈旧产物只是历史遗留，不代表当前源）；
// 也可用 `--generated <path>` 显式指定（CI / 根代理在 cargo build 后复验）。
const genArgIndex = process.argv.indexOf('--generated');
const capStat = await stat(CAP_PATH);
let generatedChecked = 0;
if (genArgIndex >= 0) {
  const target = process.argv[genArgIndex + 1];
  if (!target) failures.push('--generated 需要一个 out/capabilities.json 路径');
  else {
    const generated = JSON.parse(await readFile(path.resolve(target), 'utf8'));
    failures.push(...auditGeneratedCapabilities(cap, generated));
    generatedChecked += 1;
  }
} else {
  const generated = await findGeneratedCapabilities();
  const fresh = generated.filter((g) => g.mtimeMs >= capStat.mtimeMs);
  for (const g of fresh) {
    const parsed = JSON.parse(await readFile(g.file, 'utf8'));
    const got = auditGeneratedCapabilities(cap, parsed);
    for (const f of got) failures.push('[生成产物 ' + path.relative(ROOT, g.file).replaceAll('\\', '/') + '] ' + f);
    generatedChecked += 1;
  }
}

const self = runSelfTest(cap, conf);
for (const f of self.failures) failures.push('[自检] ' + f);

if (failures.length) {
  console.error('❌ Capabilities/CSP 白名单审计失败：');
  for (const f of failures) console.error('   - ' + f);
  process.exit(1);
}
const generatedNote = generatedChecked > 0 ? '；生成产物已校验 ' + generatedChecked + ' 份' : '；未发现比源更新的生成产物（重建后自动校验）';
console.log('✅ Capabilities/CSP 完整白名单审计通过（最小权限 + 严格 CSP' + generatedNote + '；自检 ' + self.total + '/' + self.total + '）');
