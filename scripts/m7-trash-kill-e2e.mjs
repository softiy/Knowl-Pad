#!/usr/bin/env node
// FR-TRASH-02 真 OS 强杀：1000 文件批删除中途 taskkill → 重启 → 启动恢复逐项回滚，字节一致。
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
  inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}${args === undefined ? '' : ', ' + JSON.stringify({ args })})`);
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready'); await sleep(1500);
};
const countFiles = (dir) => { let n = 0; const stack = [dir]; while (stack.length) { const d = stack.pop(); for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) stack.push(path.join(d, e.name)); else n += 1; } } return n; };
const hashDir = (dir) => { const h = createHash('sha256'); const files = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } }; walk(dir); files.sort(); for (const p of files) { h.update(path.relative(dir, p).split(path.sep).join('/')); h.update('\0'); h.update(readFileSync(p)); } return h.digest('hex'); };
const runProv = collectRunProvenance({ exePath: exe, argv });
const report = { probe: 'FR-TRASH-02 OS kill batch recovery E2E', date: new Date().toISOString(), passed: false, steps: [], error: null, ...reportProvenance(runProv) };
const mark = (name, detail = '') => report.steps.push({ name, ok: true, detail });
try {
  if (runProv.failed) throw new Error(formatProvenanceFailure(runProv));
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-trash-kill-e2e-')); appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); vault = path.join(root, 'vault'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true });
  const bulk = path.join(vault, 'bulk'); mkdirSync(bulk, { recursive: true }); for (let d = 0; d < 50; d += 1) mkdirSync(path.join(bulk, `dir-${String(d).padStart(2, '0')}`));
  for (let i = 0; i < 1000; i += 1) writeFileSync(path.join(bulk, `dir-${String(i % 50).padStart(2, '0')}`, `f-${String(i).padStart(4, '0')}.md`), `# 强杀夹具 ${i}\n\n批量强杀唯一词\n`);
  const preN = countFiles(bulk); const preHash = hashDir(bulk); if (preN !== 1000) throw new Error('pre fixture not 1000 files: ' + preN);
  const db = new DatabaseSync(path.join(realConfig, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm7-kill-e2e', Date.now(), 'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  await startApp();
  const beforeSearch = await inv('search_fulltext', { query: '批量强杀唯一词', options: {}, page: { offset: 0, limit: 1 } }); if (beforeSearch.total !== 1000) throw new Error('pre search not 1000: ' + beforeSearch.total);
  const kick = await send('Runtime.evaluate', { expression: `window.__TAURI_INTERNALS__.invoke('trash_delete_batch', ${JSON.stringify({ args: { relPath: 'bulk', recursive: true, operationId: 'oskill-1' } })}).catch(()=>{})`, awaitPromise: false }); if (kick.exceptionDetails) throw new Error('batch invoke syntax failed');
  const t0 = Date.now(); let left = 1000; while (Date.now() - t0 < 8000) { left = countFiles(bulk); if (left < 1000) break; }
  if (left === 1000) throw new Error('batch never started'); if (left === 0) throw new Error('batch finished before kill; no mid-state to kill');
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ }
  child = null; try { ws?.close(); } catch { /* closed */ } ws = null; await sleep(400);
  const mf = path.join(vault, '.knowlpad', 'trash', 'manifest.json'); const mlines = readFileSync(mf, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)); const intent = mlines.find((x) => x.kind === 'intent' && x.batch === true); if (!intent) throw new Error('no batch intent after kill'); if (mlines.some((x) => x.kind === 'commit' && x.id === intent.id)) throw new Error('kill happened after batch commit');
  report.midKill = { filesBeforeKill: left, afterKill: countFiles(bulk), batchId: intent.id }; mark('OS taskkill：批删除在 ' + left + ' 个文件仍在原处时被杀，manifest 为未提交 intent（无 commit）');
  await startApp();
  await waitFor(async () => (await inv('trash_list', { page: 1 })).total === 0, 10000, 'rollback list clear');
  if (countFiles(bulk) !== preN) throw new Error('after restart files count=' + countFiles(bulk)); if (hashDir(bulk) !== preHash) throw new Error('after restart file bytes differ');
  const afterLines = readFileSync(mf, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)); if (!afterLines.some((x) => x.kind === 'abort' && x.id === intent.id)) throw new Error('no abort line after restart');
  const afterSearch = await inv('search_fulltext', { query: '批量强杀唯一词', options: {}, page: { offset: 0, limit: 1 } }); if (afterSearch.total !== 1000) throw new Error('after restart search not 1000: ' + afterSearch.total);
  mark('重启后启动恢复：1000 文件全部回到原位且字节哈希一致，manifest 追加 abort，搜索总数回到 1000，trash_list 0');
  const clickSel = (sel) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e)return false; e.click(); return true;})()`);
  if (!(await ev(`(()=>{const row=[...document.querySelectorAll('[data-testid="tree-row"]')].find(r=>r.textContent.includes('bulk')); if(!row)return false; row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20})); return true;})()`))) throw new Error('bulk tree row missing');
  await waitFor(async () => await ev(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='删除')`), 5000, 'context delete');
  await ev(`(()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='删除').click(); return true;})()`);
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="fileops-dialog"]')`), 5000, 'fileops dialog'); if (!(await clickSel('[data-testid="fileops-submit"]'))) throw new Error('fileops submit missing');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="fileops-batch-progress"]')`), 5000, 'batch progress visible');
  const progressText = await ev(`document.querySelector('[data-testid="fileops-batch-progress"]').innerText`);
  if (!(await clickSel('[data-testid="fileops-batch-cancel"]'))) throw new Error('batch cancel button missing');
  await waitFor(() => countFiles(bulk) === preN, 30000, 'UI cancel restored 1000 files');
  await waitFor(async () => !(await ev(`!!document.querySelector('[data-testid="fileops-dialog"]')`)), 10000, 'batch dialog closed after cancel');
  if (hashDir(bulk) !== preHash) throw new Error('UI cancel restored bytes differ');
  const cancelLines = readFileSync(mf, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)); if (!cancelLines.some((x) => x.kind === 'abort')) throw new Error('no abort after UI cancel');
  if ((await inv('trash_list', { page: 1 })).total !== 0) throw new Error('trash_list not 0 after UI cancel');
  if ((await inv('search_fulltext', { query: '批量强杀唯一词', options: {}, page: { offset: 0, limit: 1 } })).total !== 1000) throw new Error('search not 1000 after UI cancel');
  report.uiCancel = { progressText, restoredFiles: countFiles(bulk) }; mark('真 UI 1000 文件批删除：显示进度后点取消，回滚后文件数/hash/搜索回到 1000，trash_list 0');
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { await cleanup(); await sleep(600); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }
