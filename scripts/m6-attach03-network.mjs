#!/usr/bin/env node
// AC-ATTACH-03 system-level network probe (real WebView2 CDP Network domain).
// Opens an isolated 1-note vault containing a remote image, displays placeholder, and asserts no external HTTP(S) request.
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const argv = process.argv.slice(2); const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', 'target/debug/knowl-pad.exe')); const jsonOut = arg('--json', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8' }).trim();
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad already running'); process.exit(2); }
let root = ''; let child = null; let ws = null;
try {
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m6-attach03-'));
  const appExe = path.join(root, 'kp-attach03-app.exe'); copyFileSync(exe, appExe);
  const config = path.join(root, 'config'); const vault = path.join(root, 'vault'); mkdirSync(config, { recursive: true }); mkdirSync(vault, { recursive: true });
  writeFileSync(path.join(vault, 'remote.md'), '# Remote\n\n![图](https://tracker.example.com/pixel.png)\n');
  const db = new DatabaseSync(path.join(config, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1');
  db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'attach03-vault', Date.now(), 'trusted');
  db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  const port = await new Promise((resolve, reject) => { const srv = createServer(); srv.once('error', reject); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, KP_CONFIG_DIR: config, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*` }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map(); const observed = []; const results = new Map(); let netEnabled = false;
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Network.requestWillBeSent' && netEnabled) { const u = m.params?.request?.url ?? ''; if (/^https?:/i.test(u)) observed.push({ id: m.params.requestId, url: u }); }
    if (m.method === 'Network.responseReceived') results.set(m.params.requestId, m.params.response?.status ?? 'response');
    if (m.method === 'Network.loadingFailed') results.set(m.params.requestId, 'FAILED ' + (m.params.errorText ?? '') + ' / ' + (m.params.blockedReason ?? 'no-block-reason'));
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error('page error: ' + JSON.stringify(r.result.exceptionDetails)); return r.result?.result?.value; };
  await send('Runtime.enable'); await send('Network.enable'); netEnabled = true;
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace');
  await sleep(4000);
  const opened = await ev(`(()=>{ const row=[...document.querySelectorAll('.file-tree__row')].find((e)=>e.textContent.includes('remote.md')); if(!row) return false; row.click(); return true; })()`);
  if (!opened) throw new Error('remote.md row not found');
  await sleep(1200);
  await ev(`document.querySelector('[data-testid="mode-read"]')?.click()`);
  await sleep(1000);
  console.error('after row click body: ' + String(await ev('document.body.innerText')).slice(0, 700).replace(/\n/g, ' | '));
  await waitFor(async () => await ev(`!!document.querySelector('.kp-remote-image') && document.body.innerText.includes('tracker.example.com')`), 15000, 'remote placeholder');
  const dom = await ev(`JSON.stringify({ placeholder: document.querySelector('.kp-remote-image')?.textContent ?? '', dataSrc: document.querySelector('.kp-remote-image')?.getAttribute('data-kp-remote-src') ?? '', activeExternalImgs: [...document.querySelectorAll('img')].filter((i)=>/^https?:/i.test(i.getAttribute('src')??'')).length })`);
  await sleep(300);
  const clicked = await ev(`(()=>{ const el=document.querySelector('.kp-remote-image'); if(!el) return false; el.click(); return true; })()`);
  await sleep(1200);
  const local = (u) => { try { const h = new URL(u).hostname; return h === 'tauri.localhost' || h === 'ipc.localhost' || h === 'localhost' || h === '127.0.0.1'; } catch { return false; } };
  const external = observed.filter((x) => !local(x.url)).map((x) => ({ url: x.url, result: results.get(x.id) ?? 'no response event' }));
  const actualExternal = external.filter((x) => typeof x.result === 'number' || (!String(x.result).startsWith('FAILED') && x.result !== 'no response event'));
  const report = { date: new Date().toISOString(), profile: 'real WebView2 CDP Network probe', note: 'remote.md contains ![图](https://tracker.example.com/pixel.png)', dom: JSON.parse(dom), externalRequestAttempts: external, externalResponseCount: actualExternal.length, zeroExternalResponses: actualExternal.length === 0, zeroTrackerRequests: !external.some((x) => x.url.includes('tracker.example.com')), zeroExternalRequests: external.length === 0, placeholderClicked: clicked, clickPath: 'real CDP click on placeholder dispatched through MarkdownView→openExternal; actual OS browser launch is covered by unit test spy only' };
  console.log(JSON.stringify(report, null, 2)); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n');
  if (external.length > 0) process.exitCode = 1;
} catch (err) { console.error('PROBE_FAILED: ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1; }
finally { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } if (root) console.error('isolated root: ' + root); }
