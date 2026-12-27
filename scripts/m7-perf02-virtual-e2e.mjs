#!/usr/bin/env node
// M7 PERF-02 真实窗口虚拟滚动 E2E：205 条回收站项，50/页虚拟化，量测相邻行无重叠且滚动移窗。
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const argv = process.argv.slice(2); const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', 'target/release/knowl-pad.exe')); const jsonOut = arg('--json', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8' }).trim();
if (!existsSync(exe)) { console.error('release exe not found: ' + exe); process.exit(2); }
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad already running'); process.exit(2); }
let root = '', child = null, ws = null; let realConfig = '', profileBackup = '', swapped = false, installed = false;
const restoreProfile = async () => { if (!realConfig) return; if (!swapped) { if (installed) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); swapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED ' + profileBackup); process.exitCode = 1; };
const cleanup = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } };
const report = { probe: 'M7 PERF-02 >200 virtual scroll geometry E2E', date: new Date().toISOString(), passed: false, steps: [], error: null };
const mark = (name, detail = '') => report.steps.push({ name, ok: true, detail });
try {
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-trash-e2e-')); const appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); const vault = path.join(root, 'vault'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true }); mkdirSync(path.join(vault, 'archive'), { recursive: true });
  writeFileSync(path.join(vault, 'alpha.md'), '# Alpha\n\n星河独有 [[beta]] [[gamma]]\n\n#trashprobe\n');
  writeFileSync(path.join(vault, 'beta.md'), '# Beta\n\nbeta 原内容 [[alpha]]\n\n#trashprobe\n');
  writeFileSync(path.join(vault, 'gamma.md'), '# Gamma\n\ngamma 原内容\n');
  const betaOrig = readFileSync(path.join(vault, 'beta.md'), 'utf8');
  writeFileSync(path.join(vault, 'asset.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const wav = Buffer.alloc(44 + 8820); wav.write('RIFF', 0); wav.writeUInt32LE(36 + 8820, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(8820, 40); writeFileSync(path.join(vault, 'sound.wav'), wav);
  writeFileSync(path.join(vault, 'pic-note.md'), '# 图片正向\n\n图片正向独有\n\n![本地图](asset.png)\n\n![[asset.png]]\n');
  writeFileSync(path.join(vault, 'archive', '.keep'), '');
  const db = new DatabaseSync(path.join(realConfig, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm7-e2e', Date.now(), 'trusted'); db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  const port = await new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2') }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) { p.reject(new Error(m.error.message)); } else { p.resolve(m.result); } } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready'); await sleep(2000);
  const inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}${args === undefined ? '' : ', ' + JSON.stringify({ args })})`);
  const click = async (sel) => await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e)return false; e.click(); return true;})()`);
  const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
  const searchTotal = async (q) => (await inv('search_fulltext', { query: q, options: {}, page: { offset: 0, limit: 20 } })).total;
  const rowExists = (name) => ev(`[...document.querySelectorAll('[data-testid="tree-row"]')].some(r=>r.textContent.includes(${JSON.stringify(name)}))`);
  const bulk = Array.from({ length: 205 }, (_, i) => `bulk-${String(i).padStart(3, '0')}.md`);
  for (const rel of bulk) writeFileSync(path.join(vault, rel), `# ${rel}\n`);
  await sleep(800);
  const deleted = await ev(`(async()=>{let n=0; for(const rel of ${JSON.stringify(bulk)}) { const r=await window.__TAURI_INTERNALS__.invoke('file_delete', {args:{relPath:rel,recursive:false}}); if(r.trashedCount!==1) throw new Error('file_delete '+rel); n++; } return n; })()`);
  if (deleted !== 205) throw new Error('deleted count '+deleted);
  let total = 0; for(let i=0;i<50;i++){ const page=await inv('trash_list',{page:1}); total=page.total; if(total>=205) break; await sleep(200); }
  if(total!==205) throw new Error('trash total '+total);
  report.trashTotal = total; report.pageRowsExpected = 50;
  await ev(`location.hash='#/trash'`);
  await waitFor(() => exists('[data-testid="trash-view"]'), 5000, 'trash view');
  await waitFor(async () => await ev(`document.querySelector('[data-testid="trash-scroll"]')?.getAttribute('data-virtualized') === 'true'`), 5000, 'virtualized trash');
  await waitFor(async () => (await ev(`document.querySelectorAll('[data-trash-id]').length`)) > 0, 5000, 'virtual rows');
  const measure = () => ev(`(()=>{const sc=document.querySelector('[data-testid="trash-scroll"]'); const rows=[...document.querySelectorAll('[data-trash-id]')]; const rs=rows.map(r=>r.getBoundingClientRect()); let overlaps=0; for(let i=1;i<rs.length;i++) if(rs[i].top < rs[i-1].bottom-0.5) overlaps++; const heights=[...new Set(rs.map(r=>Math.round(r.height*100)/100))]; return {count:rows.length, heights, overlaps, scrollHeight:sc.scrollHeight, clientHeight:sc.clientHeight, scrollTop:sc.scrollTop, first:rows[0]?.getAttribute('data-trash-id')??null, last:rows[rows.length-1]?.getAttribute('data-trash-id')??null};})()`);
  const before = await measure();
  if (before.count >= 50) throw new Error('virtual window rendered all page rows: '+JSON.stringify(before));
  if (before.overlaps !== 0) throw new Error('real rows overlap: '+JSON.stringify(before));
  if (before.heights.length !== 1 || before.heights[0] !== 56) throw new Error('row outer height != 56: '+JSON.stringify(before));
  if (before.scrollHeight < 2400) throw new Error('virtual scroll spacer too short: '+JSON.stringify(before));
  report.before = before;
  await ev(`(()=>{const s=document.querySelector('[data-testid="trash-scroll"]'); s.scrollTop=56*20; s.dispatchEvent(new Event('scroll')); return s.scrollTop;})()`);
  await waitFor(async () => (await ev(`document.querySelector('[data-trash-id]')?.getAttribute('data-trash-id')`)) !== before.first, 3000, 'window moved after scroll');
  const after = await measure();
  if (after.overlaps !== 0) throw new Error('after scroll rows overlap: '+JSON.stringify(after));
  if (after.heights.length !== 1 || after.heights[0] !== 56) throw new Error('after scroll row height != 56: '+JSON.stringify(after));
  if (after.first === before.first) throw new Error('first visible row did not change');
  report.after = after;
  mark('PERF-02 真机：205 条/50 页、data-virtualized=true，窗口 ' + before.count + ' 行，行高 56 无重叠；scrollTop=1120 后首行 ' + before.first + '→' + after.first + '，spacer ' + before.scrollHeight);
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { await cleanup(); await sleep(600); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }
