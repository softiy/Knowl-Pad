#!/usr/bin/env node
// FR-LINK-23 真机：真实索引/命令链路预览 → 最短路径转换 → 备份 → 回滚 → 完整相对路径转换。
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectRunProvenance, formatProvenanceFailure, reportProvenance } from './lib/e2e-provenance.mjs';
const argv = process.argv.slice(2); const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', 'target/release/knowl-pad.exe')); const jsonOut = arg('--json', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8' }).trim();
if (!existsSync(exe)) { console.error('release exe not found: ' + exe); process.exit(2); }
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad already running'); process.exit(2); }
let root = '', child = null, ws = null, appExe = '', vault = '', realConfig = '', profileBackup = '', swapped = false, installed = false; let ev = null, inv = null, send = null;
const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
const restoreProfile = async () => { if (!realConfig) return; if (!swapped) { if (installed) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); swapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED ' + profileBackup); process.exitCode = 1; };
const cleanup = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } };
const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const startApp = async () => {
  const fixedPort = Number(arg('--cdp-port', '0')); const port = Number.isInteger(fixedPort) && fixedPort > 0 ? fixedPort : await freePort(); const localApp = path.join(root, 'local');
  child = spawn(appExe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2') }, stdio: 'ignore' });
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) { p.reject(new Error(m.error.message)); } else { p.resolve(m.result); } } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args ?? {})})`);
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready'); await sleep(1500);
};
const runProv = collectRunProvenance({ exePath: exe, argv });
const report = { probe: 'FR-LINK-23 link format preview/apply/rollback E2E', date: new Date().toISOString(), passed: false, steps: [], error: null, ...reportProvenance(runProv) };
const mark = (name) => report.steps.push({ name, ok: true });
const readVault = (rel) => readFileSync(path.join(vault, rel), 'utf8');
let original = {};
try {
  if (runProv.failed) throw new Error(formatProvenanceFailure(runProv));
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-link-format-e2e-')); appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); vault = path.join(root, 'vault'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true });
  original = {
    'folder/note.md': '# 目标\n',
    'index.md': '见 [[folder/note]] 与 ![[folder/note|别名]]\n',
    'boundary.md': '[[folder/note]] [[folder/note#标题]]\n\n`[[folder/note]]`\n\n```\n[[folder/note]]\n```\n',
    'a/foo.md': '# a\n', 'b/foo.md': '# b\n', 'amb.md': '[[foo]]\n', 'dang.md': '[[no-such-note]]\n',
  };
  for (const [rel, text] of Object.entries(original)) { mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true }); writeFileSync(path.join(vault, rel), text); }
  const db = new DatabaseSync(path.join(realConfig, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm7-link-format-e2e', Date.now(), 'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  await startApp();
  const p1 = await ev(`window.__TAURI_INTERNALS__.invoke('link_format_preview', {targetFormat:'shortest'}).catch(e=>{ return {__error:String(e?.message ?? e), code:e?.code ?? null, raw:e}; })`);
  if (p1.__error) throw new Error('shortest preview rejected: ' + JSON.stringify(p1));
  if (p1.fileCount !== 2 || p1.spanCount !== 3) throw new Error('shortest preview counts: ' + JSON.stringify(p1));
  const skipped1 = (p1.skipped || []).join('\n'); for (const word of ['锚点', '歧义', '悬空']) if (!skipped1.includes(word)) throw new Error('skipped missing ' + word + ': ' + skipped1);
  report.previewShortest = { fileCount: p1.fileCount, spanCount: p1.spanCount, skipped: p1.skipped };
  mark('真机 preview shortest：2 文件 / 3 处；锚点/歧义/悬空逐条 skipped，不含代码块');
  const a1 = await ev(`window.__TAURI_INTERNALS__.invoke('link_rewrite_apply', {previewId: ${JSON.stringify(p1.previewId)}}).catch(e=>{ return {__error:String(e?.message ?? e), code:e?.code ?? null, raw:e}; })`);
  if (a1.__error) throw new Error('shortest apply rejected: ' + JSON.stringify(a1));
  if (a1.fileCount !== 2 || a1.spanCount !== 3) throw new Error('shortest apply counts: ' + JSON.stringify(a1));
  if (readVault('index.md') !== '见 [[note]] 与 ![[note|别名]]\n') throw new Error('index.md not shortest');
  if (!readVault('boundary.md').startsWith('[[note]] [[folder/note#标题]]')) throw new Error('boundary anchor/code changed unexpectedly');
  const backups = readdirSync(path.join(vault, '.knowlpad', 'backup')); if (backups.length === 0) throw new Error('no backup dir');
  report.shortest = { operationId: a1.operationId, backupDirs: backups.length };
  mark('link_rewrite_apply 复用 M4：别名/embed 保留、锚点/代码块未动、备份产生');
  await ev(`window.__TAURI_INTERNALS__.invoke('index_rebuild', {force: true})`); await sleep(200);
  const p2 = await inv('link_format_preview', { targetFormat: 'fullRelative' });
  if (p2.fileCount !== 2 || p2.spanCount !== 3) throw new Error('fullRelative preview counts: ' + JSON.stringify(p2));
  report.previewFull = { fileCount: p2.fileCount, spanCount: p2.spanCount, skipped: p2.skipped };
  const a2 = await inv('link_rewrite_apply', { previewId: p2.previewId });
  if (readVault('index.md') !== '见 [[folder/note]] 与 ![[folder/note|别名]]\n') throw new Error('index.md not fullRelative after apply');
  if (!readVault('boundary.md').startsWith('[[folder/note]] [[folder/note#标题]]')) throw new Error('fullRelative boundary changed unexpectedly');
  await sleep(200); await inv('link_rewrite_rollback', { operationId: a2.operationId });
  if (readVault('index.md') !== '见 [[note]] 与 ![[note|别名]]\n') throw new Error('fullRelative rollback did not return to shortest');
  await inv('link_rewrite_rollback', { operationId: a1.operationId });
  for (const rel of ['index.md', 'boundary.md']) if (readVault(rel) !== original[rel]) throw new Error('final rollback not original: ' + rel);
  mark('fullRelative 方向：同源 preview→apply 回完整路径；两次 rollback 逐级回到最短与原始内容');
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { await cleanup(); await sleep(500); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }