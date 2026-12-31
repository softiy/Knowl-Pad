#!/usr/bin/env node
// DEBT-41 真机锁库启动：外部独占 global.db → 有界重试 → /welcome 显示非模态降级横幅。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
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
let root = '', child = null, ws = null, realConfig = '', profileBackup = '', swapped = false, installed = false, lock = null;
const runProv = collectRunProvenance({ exePath: exe, argv });
const report = { probe: 'DEBT-41 real exclusive-lock startup E2E', date: new Date().toISOString(), passed: false, steps: [], error: null, ...reportProvenance(runProv) };
const restoreProfile = async () => { if (!realConfig) return; if (!swapped) { if (installed) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); swapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED ' + profileBackup); process.exitCode = 1; };
const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
try {
  if (runProv.failed) throw new Error(formatProvenanceFailure(runProv));
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-debt41-lock-e2e-')); const appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const bc = path.join(root, 'profile-backup'); profileBackup = path.join(bc, 'com.knowlpad.desktop');
  if (existsSync(realConfig)) { mkdirSync(bc, { recursive: true }); renameSync(realConfig, profileBackup); swapped = true; }
  mkdirSync(realConfig, { recursive: true }); installed = true; mkdirSync(localApp, { recursive: true });
  lock = new DatabaseSync(path.join(realConfig, 'global.db'));
  lock.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  lock.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1'); lock.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1');
  lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
  report.lockHeld = true;
  const fixedPort = Number(arg('--cdp-port', '0')); const port = Number.isInteger(fixedPort) && fixedPort > 0 ? fixedPort : await new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const t0 = Date.now();
  child = spawn(appExe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2') }, stdio: 'ignore' });
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map(); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="welcome-global-degraded"]')`), 30000, 'welcome degraded banner');
  const elapsedMs = Date.now() - t0; const text = await ev(`document.querySelector('[data-testid="welcome-global-degraded"]').innerText`); const hash = await ev('location.hash');
  if (!text.includes('默认设置启动') || !text.includes('上次打开的知识库未自动恢复')) throw new Error('degraded banner text wrong: ' + text);
  if (hash !== '#/welcome') throw new Error('degraded startup not on welcome: ' + hash);
  report.elapsedMs = elapsedMs; report.hash = hash; report.bannerText = text; report.steps.push({ name: '外部排他锁 → 有界重试耗尽 → /welcome 非模态显示降级横幅', ok: true });
  report.dismissed = await ev(`(()=>{const b=document.querySelector('[data-testid="welcome-global-degraded-dismiss"]'); if(!b)return false; b.click(); return true;})()`); await sleep(200);
  if (!report.dismissed || await ev(`!!document.querySelector('[data-testid="welcome-global-degraded"]')`)) throw new Error('degraded banner not dismissible');
  await sleep(500);
  const logText = readdirSync(path.join(realConfig, 'logs')).filter((n) => n.includes('knowl-pad')).map((n) => readFileSync(path.join(realConfig, 'logs', n), 'utf8')).join('\n');
  if (!logText.includes('全局库启动有界等待耗尽')) throw new Error('bounded startup exhaustion ERROR log missing');
  report.logHasBoundedError = true; report.steps.push({ name: '启动耗尽 ERROR 日志包含有界等待耗尽', ok: true });
  report.passed = true;
} catch (err) { report.error = err instanceof Error ? err.stack : String(err); process.exitCode = 1; }
finally { try { lock?.exec('ROLLBACK'); lock?.close(); } catch { /* already closed */ } try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } await sleep(400); await restoreProfile(); report.date = new Date().toISOString(); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (root) console.error('isolated root: ' + root); }
