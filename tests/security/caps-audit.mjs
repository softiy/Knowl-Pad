#!/usr/bin/env node
// AC-SEC-02：Capabilities 最小权限与 CSP 的**完整白名单**审计（M7 D-68）。
// 不是只 grep 几个 denylist：任何未列出的 permission 或 CSP 指令都算失败。
import { readFile } from 'node:fs/promises';
import process from 'node:process';

const cap = JSON.parse(await readFile('src-tauri/capabilities/default.json', 'utf8'));
const conf = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
const failures = [];
const permissions = cap.permissions ?? [];
const primitives = permissions.filter((p) => typeof p === 'string').sort();
const objects = permissions.filter((p) => typeof p === 'object' && p !== null);

// M7 逐项核对后的最小白名单；新增任何权限都要先经过 SEC-05/AC-SEC-02 复审。
const allowedPrimitives = [
  'core:default',
  'core:event:default',
  'core:path:default',
  'core:window:default',
  'dialog:allow-open',
  'opener:default',
  'process:allow-restart',
];
for (const p of primitives) if (!allowedPrimitives.includes(p)) failures.push('未在白名单的权限：' + p);
for (const p of allowedPrimitives) if (!primitives.includes(p)) failures.push('缺少必需权限：' + p);
const all = JSON.stringify(permissions);
for (const re of [/fs:allow-/, /shell:allow-execute/, /shell:allow-spawn/, /process:allow-exit/, /http:/, /core:webview:allow-create-webview-window/, /notification:/]) {
  if (re.test(all)) failures.push('命中禁止权限：' + re);
}
if (objects.length !== 1 || objects[0].identifier !== 'shell:allow-open') {
  failures.push('只允许一个对象权限声明 shell:allow-open');
} else {
  const urls = (objects[0].allow ?? []).map((a) => a.url).sort();
  const want = ['https://**', 'mailto:**'].sort();
  if (JSON.stringify(urls) !== JSON.stringify(want)) {
    failures.push('shell:allow-open URL 白名单必须且只能是 https://** 与 mailto:**，实得：' + JSON.stringify(urls));
  }
}

// CSP：完整逐指令比对（style-src 的 unsafe-inline 是 D-68/DEBT-02 已登记的唯一例外）。
const csp = conf.app?.security?.csp ?? {};
const wantCsp = {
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
for (const [key, value] of Object.entries(wantCsp)) {
  if (csp[key] !== value) failures.push(`CSP ${key} 应为 ${value}，实得 ${csp[key]}`);
}
for (const key of Object.keys(csp)) if (!(key in wantCsp)) failures.push('CSP 有未在白名单的指令：' + key);
if (conf.app?.withGlobalTauri !== false) failures.push('withGlobalTauri 必须为 false');
if (conf.app?.security?.dangerousDisableAssetCspModification !== false) failures.push('禁止关闭 asset CSP 自动追加');

// AC-SEC-03：WebView2 的 Microsoft 背景 sign-in 会绕过 CDP/代理；M7 加 msOneAuthWAM 后 10 分钟探针 TCP 外连为 0。
// 该 flag 一旦被删，AC-SEC-03 的进程级证据会复发；所以把生产配置写入门禁，而不是只靠探针记忆。
const mainWindow = (conf.app?.windows ?? []).find((w) => w.label === 'main');
const browserArgs = String(mainWindow?.additionalBrowserArgs ?? '');
const disabledFeatures = (browserArgs.match(/--disable-features=([^\s]+)/)?.[1] ?? '').split(',').filter(Boolean);
if (!disabledFeatures.includes('msOneAuthWAM')) {
  failures.push('main additionalBrowserArgs 的 --disable-features 必须含 msOneAuthWAM（AC-SEC-03 / M7）');
}

if (failures.length) {
  console.error('❌ Capabilities/CSP 白名单审计失败：');
  for (const f of failures) console.error('   - ' + f);
  process.exit(1);
}
console.log('✅ Capabilities/CSP 完整白名单审计通过（最小权限 + 严格 CSP）');
