#!/usr/bin/env node
// AC-TRASH-04 真启动 E2E：autoExpire=false 首次启动不删 → 开启后重启只删 31 天项 → 改 expireDays 即时清理。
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
let root = '', child = null, ws = null, appExe = '', vault = '', realConfig = '', profileBackup = '', swapped = false, installed = false; let ev = null, inv = null;
const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
const restoreProfile = async () => { if (!realConfig) return; if (!swapped) { if (installed) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); swapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED ' + profileBackup); process.exitCode = 1; };
const cleanup = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } };
const stopApp = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } child = null; ws = null; await sleep(800); };
const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const startApp = async () => {
  const fixedPort = Number(arg('--cdp-port', '0')); const port = Number.isInteger(fixedPort) && fixedPort > 0 ? fixedPort : await freePort(); const localApp = path.join(root, 'local');
  child = spawn(appExe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2') }, stdio: 'ignore' });
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) { p.reject(new Error(m.error.message)); } else { p.resolve(m.result); } } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}${args === undefined ? '' : ', ' + JSON.stringify({ args })})`);
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready'); await sleep(1500);
};
const runProv = collectRunProvenance({ exePath: exe, argv });
const report = { probe: 'AC-TRASH-04 real-startup expiry E2E', date: new Date().toISOString(), passed: false, steps: [], error: null, ...reportProvenance(runProv) };
const mark = (name, detail = '') => report.steps.push({ name, ok: true, detail });
try {
  if (runProv.failed) throw new Error(formatProvenanceFailure(runProv));
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-trash-expire-e2e-')); appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); vault = path.join(root, 'vault'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true });
  writeFileSync(path.join(vault, 'survivor.md'), '# Survivor\n\n存活笔记\n');
  const day = 86_400_000; const now = Date.now(); const trashDir = path.join(vault, '.knowlpad', 'trash'); mkdirSync(path.join(trashDir, '2026-12'), { recursive: true });
  const old31 = { batch: false, deletedAtMs: now - 31 * day, id: 'expire31', isDir: false, kind: 'intent', originalRelPath: 'old31.md', trashRelPath: '.knowlpad/trash/2026-12/expire31-old31.md', v: 1 };
  const old29 = { ...old31, deletedAtMs: now - 29 * day, id: 'expire29', originalRelPath: 'old29.md', trashRelPath: '.knowlpad/trash/2026-12/expire29-old29.md' };
  writeFileSync(path.join(vault, old31.trashRelPath), '# old31\n\nEXPIRE_SECRET_CONTENT_31\n'); writeFileSync(path.join(vault, old29.trashRelPath), '# old29\n\nEXPIRE_SECRET_CONTENT_29\n');
  writeFileSync(path.join(trashDir, 'manifest.json'), [old31, old29].flatMap((r) => [JSON.stringify(r), JSON.stringify({ id: r.id, kind: 'commit', v: 1 })]).join('\n') + '\n');
  const db = new DatabaseSync(path.join(realConfig, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm7-expire-e2e', Date.now(), 'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('trash.autoExpire', 'false'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('trash.expireDays', '30'); db.close();
  await startApp();
  let page1 = await inv('trash_list', { page: 1 });
  if (page1.total !== 2) throw new Error('autoExpire=false startup deleted something: ' + JSON.stringify(page1));
  mark('autoExpire=false 首次真实启动：31 天与 29 天项都保留，不清理');
  await inv('preference_set', { entries: { 'trash.autoExpire': true } });
  await stopApp(); await startApp();
  await waitFor(async () => (await inv('trash_list', { page: 1 })).total === 1, 10000, 'startup cleanup old31');
  const page2 = await inv('trash_list', { page: 1 }); const remaining = page2.items.map((x) => x.originalRelPath);
  if (remaining[0] !== 'old29.md') throw new Error('wrong survivor after startup cleanup: ' + JSON.stringify(remaining));
  if (existsSync(path.join(vault, old31.trashRelPath))) throw new Error('old31 trash file still exists after startup cleanup');
  if (!existsSync(path.join(vault, old29.trashRelPath))) throw new Error('old29 trash file unexpectedly deleted');
  const logs = () => { const dir = path.join(realConfig, 'logs'); return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('knowl-pad.log')).map((n) => readFileSync(path.join(dir, n), 'utf8')).join('\n') : ''; };
  await waitFor(() => logs().includes('回收站启动过期清理完成'), 5000, 'cleanup log');
  if (!/deleted_count\s*=\s*1/.test(logs())) throw new Error('cleanup log lacks deleted_count=1');
  if (logs().includes('EXPIRE_SECRET_CONTENT_31')) throw new Error('log leaked deleted note content');
  mark('autoExpire=true 重启：真实启动清理只删 31 天项、29 天项保留；日志有 deleted_count=1 且无正文');
  await inv('preference_set', { entries: { 'trash.expireDays': 28 } });
  const result = await inv('trash_cleanup_expired');
  if (result.deletedCount !== 1) throw new Error('changed expireDays=28 not immediate: ' + JSON.stringify(result));
  if ((await inv('trash_list', { page: 1 })).total !== 0) throw new Error('29-day item should be deleted after expireDays=28');
  if (existsSync(path.join(vault, old29.trashRelPath))) throw new Error('old29 trash file should be gone after cleanup');
  if (logs().includes('EXPIRE_SECRET_CONTENT_29')) throw new Error('log leaked old29 content');
  mark('改 expireDays=28 即时生效：trash_cleanup_expired 删除 29 天项，清单清空，日志仍无正文');
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { await cleanup(); await sleep(600); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }
