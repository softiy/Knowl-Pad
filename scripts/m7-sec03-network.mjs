#!/usr/bin/env node
// AC-SEC-03：release + 干净 profile + 100 篇含远程图，10 分钟操作；CDP Network + 本地代理 + 进程 TCP 取样。
import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import { collectRunProvenance, formatProvenanceFailure, reportProvenance } from './lib/e2e-provenance.mjs';
const argv = process.argv.slice(2); const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', 'target/release/knowl-pad.exe'));
const minutes = Number(arg('--minutes', '10')); const jsonOut = arg('--json', '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8' }).trim();
if (!existsSync(exe)) { console.error('release exe not found: ' + exe); process.exit(2); }
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad already running'); process.exit(2); }
const runProv = collectRunProvenance({ exePath: exe, argv });
const localUrl = (u) => { try { const h = new URL(u).hostname; return h === 'tauri.localhost' || h === 'ipc.localhost' || h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost'); } catch { return true; } };
const isLocalAddr = (remote) => { const s = String(remote ?? ''); const i = s.lastIndexOf(':'); const a = (i >= 0 ? s.slice(0, i) : s).replace(/^\[|\]$/g, ''); return a === '::1' || a === '::' || a === '0.0.0.0' || a.startsWith('127.') || a.startsWith('fe80:') || a.startsWith('169.254.'); };
let root = '', child = null, ws = null, proxy = null;
let realConfig = '', profileBackup = '', profileSwapped = false, profileInstalled = false;
const restoreProfile = async () => { if (!realConfig) return; if (!profileSwapped) { if (profileInstalled) rmSync(realConfig, { recursive: true, force: true }); return; } for (let i = 0; i < 20; i += 1) { try { rmSync(realConfig, { recursive: true, force: true }); renameSync(profileBackup, realConfig); profileSwapped = false; return; } catch { await sleep(200); } } console.error('PROFILE_RESTORE_FAILED backup=' + profileBackup); process.exitCode = 1; };
const cleanup = async () => { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } try { await proxy?.close(); } catch { /* closed */ } };
try {
  if (runProv.failed) throw new Error(formatProvenanceFailure(runProv));
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m7-sec03-'));
  const appExe = path.join(root, 'knowl-pad.exe'); copyFileSync(exe, appExe);
  const localApp = path.join(root, 'local'); realConfig = path.join(process.env.APPDATA || '', 'com.knowlpad.desktop'); if (!process.env.APPDATA) throw new Error('APPDATA missing'); const backupContainer = path.join(root, 'profile-backup'); profileBackup = path.join(backupContainer, 'com.knowlpad.desktop');
  const config = realConfig; const vault = path.join(root, 'vault'); if (existsSync(realConfig)) { mkdirSync(backupContainer, { recursive: true }); renameSync(realConfig, profileBackup); profileSwapped = true; }
  mkdirSync(config, { recursive: true }); profileInstalled = true; mkdirSync(localApp, { recursive: true }); mkdirSync(vault, { recursive: true });
  const noteCount = 100; const remoteUrls = [];
  for (let i = 0; i < noteCount; i += 1) {
    const id = String(i).padStart(3, '0'); const next = String((i + 1) % noteCount).padStart(3, '0'); const url = `https://tracker.example.com/pixel-${id}.png`;
    remoteUrls.push(url);
    writeFileSync(path.join(vault, `note-${id}.md`), `# 探针笔记 ${id}\n\n极光 公共检索词 内容 ${id}\n\n[[note-${next}]] [[note-000]]\n\n#probe/common #probe/g${i % 10}\n\n![远程图](${url})\n`);
  }
  const db = new DatabaseSync(path.join(config, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1');
  db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'sec03-vault', Date.now(), 'trusted');
  db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  const proxyRequests = []; proxy = await new Promise((resolve, reject) => {
    const srv = createHttpServer((req, res) => { proxyRequests.push({ at: new Date().toISOString(), method: req.method, host: req.headers.host || '', url: req.url || '' }); res.writeHead(502); res.end('blocked by AC-SEC-03 probe'); });
    srv.on('connect', (req, socket) => { proxyRequests.push({ at: new Date().toISOString(), method: 'CONNECT', host: req.url || '' }); socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); socket.destroy(); });
    srv.once('error', reject); const fixedProxyPort = Number(arg('--proxy-port', '0')); srv.listen(Number.isInteger(fixedProxyPort) && fixedProxyPort > 0 ? fixedProxyPort : 0, '127.0.0.1', () => resolve({ port: srv.address().port, requests: proxyRequests, close: () => new Promise((r) => srv.close(r)) }));
  });
  const fixedPort = Number(arg('--cdp-port', '0')); const cdpPort = Number.isInteger(fixedPort) && fixedPort > 0 ? fixedPort : await new Promise((resolve, reject) => { const s = createNetServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const proxyArg = `http://127.0.0.1:${proxy.port}`;
  const webArgs = `--remote-debugging-port=${cdpPort} --remote-allow-origins=* --proxy-server=${proxyArg} --proxy-bypass-list=<-loopback> --disable-background-networking --disable-component-update --disable-sync --disable-extensions --disable-default-apps --disable-domain-reliability --disable-client-side-phishing-detection --disable-breakpad --disable-crash-reporter --no-pings --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msOneAuthWAM,msLazyLoadOneAuthInWebView,msLoadOneAuthInBackground,msForceOneAuthWAM,OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions`;
  child = spawn(appExe, [], { env: { ...process.env, LOCALAPPDATA: localApp, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: webArgs, WEBVIEW2_USER_DATA_FOLDER: path.join(localApp, 'webview2'), HTTP_PROXY: proxyArg, HTTPS_PROXY: proxyArg, ALL_PROXY: proxyArg, NO_PROXY: 'localhost,127.0.0.1,::1' }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map(); const external = []; const internal = []; const wsUrls = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); return; } if (m.method === 'Network.requestWillBeSent') { const u = m.params?.request?.url ?? ''; if (/^https?:/i.test(u)) { if (localUrl(u)) internal.push(u); else external.push({ at: new Date().toISOString(), url: u, method: m.params.request.method, type: m.params.type }); } } if (m.method === 'Network.webSocketCreated') { const u = m.params?.url ?? ''; if (!localUrl(u)) wsUrls.push(u); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  await send('Runtime.enable'); await send('Network.enable');
  try { await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace'); } catch (err) { console.error('WORKSPACE_DEBUG url=' + page.url + ' title=' + await ev('document.title').catch(() => '?') + ' body=' + String(await ev('document.body.innerText.slice(0,2000)').catch(() => '?')).slice(0,2000)); throw err; }
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 60000, 'index ready');
  await sleep(2500);
  const inv = (cmd, args) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}${args === undefined ? '' : ', ' + JSON.stringify({ args })})`);
  const click = async (sel) => await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e)return false; e.click(); return true;})()`);
  const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
  const failures = []; const opCounts = {}; const note = (name, ok, detail = '') => { opCounts[name] = (opCounts[name] || 0) + 1; if (!ok) failures.push({ at: new Date().toISOString(), name, detail: String(detail).slice(0, 500) }); };
  const step = async (name, fn) => { try { const r = await fn(); note(name, true); return r; } catch (err) { note(name, false, err instanceof Error ? err.message : err); return null; } };
  const metrics = {};
  metrics.baseline = await step('invoke:baseline', async () => { const s = await inv('search_fulltext', { query: '极光', options: {}, page: { offset: 0, limit: 20 } }); metrics.searchTotal = s.total; metrics.searchHits = s.items.length; const g = await inv('graph_full', {}); metrics.graphNodes = g.nodes?.length ?? g.nodeCount; metrics.graphEdges = g.edges?.length ?? g.edgeCount; const t = await inv('tag_tree'); metrics.tagTree = JSON.stringify(t).length; metrics.tagTop = t.length; const q = await inv('search_quick_open', { query: 'note-0', limit: 20 }); metrics.quickOpen = q.length; return { total: s.total, graph: g.nodeCount }; });
  const uiSearch = async (query) => {
    if (!(await exists('[data-testid="search-panel"]'))) { if (!(await click('[data-testid="ribbon-search"]'))) throw new Error('ribbon-search missing'); }
    await waitFor(async () => await exists('[data-testid="search-panel"]'), 5000, 'search panel');
    const ok = await ev(`(()=>{const el=document.querySelector('[data-testid="search-input"]'); if(!el)return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el,${JSON.stringify(query)}); el.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`); if (!ok) throw new Error('search input missing');
    await waitFor(async () => await ev(`document.querySelectorAll('[data-testid="search-result"]').length>0`), 10000, 'search result');
    return await ev(`document.querySelector('[data-testid="search-total"]')?.textContent ?? ''`);
  };
  const closeSearchIfOpen = async () => { if (await exists('[data-testid="search-panel"]')) await click('[data-testid="search-close"]'); };
  const tagSel = '[data-testid="workspace-tag-panel"], [data-testid="tag-panel"]';
  await step('ui:search-open-result-remote-placeholder', async () => { try {
    await uiSearch('极光');
    if (!(await click('[data-testid="search-result"]'))) throw new Error('search result not clickable');
    await waitFor(async () => await exists('[data-testid="mode-read"]'), 10000, 'editor mode');
    await click('[data-testid="mode-read"]'); await sleep(200);
    try { await waitFor(async () => await ev(`document.querySelectorAll('.kp-remote-image').length>0`), 8000, 'remote image placeholder'); } catch (err) { console.error('REMOTE_DEBUG body=' + String(await ev('document.body.innerText.slice(0,1200)').catch(() => '?')).replace(/\n/g, ' | ')); throw err; }
    const snap = JSON.parse(await ev(`JSON.stringify({placeholder:document.querySelector('.kp-remote-image')?.textContent??'',src:document.querySelector('.kp-remote-image')?.getAttribute('data-kp-remote-src')??'',externalImgs:[...document.querySelectorAll('img')].filter(i=>/^https?:/i.test(i.getAttribute('src')??'')).length})`));
    metrics.remotePlaceholder = snap.placeholder; metrics.remoteSrc = snap.src; metrics.externalImgCount = snap.externalImgs; if (snap.externalImgs) throw new Error('external img src present');
    await step('ui:mode-edit', async () => { await click('[data-testid="mode-edit"]'); await waitFor(async () => await exists('[contenteditable="true"]'), 15000, 'vditor editable'); await click('[data-testid="mode-read"]'); });
    await sleep(200);
  } finally { await closeSearchIfOpen(); await sleep(100); } });
  await step('ui:graph', async () => { await click('[data-testid="ribbon-graph"]'); await waitFor(async () => await exists('[data-testid="graph-view"]'), 10000, 'graph view'); await waitFor(async () => /节点/.test(await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent ?? ''`)), 30000, 'graph stats'); metrics.graphUi = await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent ?? ''`); await click('[data-testid="graph-close"]'); await waitFor(async () => !(await exists('[data-testid="graph-view"]')), 5000, 'graph close'); });
  await step('ui:tags', async () => { await click('[data-testid="ribbon-tags"]'); await waitFor(async () => await exists(tagSel), 10000, 'tag panel'); await waitFor(async () => await ev(`document.querySelectorAll('[data-testid="tag-tree-row"]').length>0`), 10000, 'tag rows'); metrics.tagUi = await ev(`document.querySelector('[data-testid="tag-total"]')?.textContent ?? ''`); await click('[data-testid="tag-panel-close"]'); await waitFor(async () => !(await exists(tagSel)), 5000, 'tag close'); });
  await step('ui:trash', async () => { await click('[data-testid="ribbon-trash"]'); await waitFor(async () => await exists('[data-testid="trash-view"]'), 10000, 'trash view'); await click('[data-testid="trash-close"]'); await waitFor(async () => !(await exists('[data-testid="trash-view"]')), 5000, 'trash close'); });
  const original = (await inv('note_read', { relPath: 'note-000.md' })).content; let editCounter = 0;
  const doEdit = async () => { const nr = await inv('note_read', { relPath: 'note-000.md' }); editCounter += 1; const marker = `\n\n探测编辑 ${editCounter}`; const wr = await inv('note_write', { relPath: 'note-000.md', content: nr.content + marker, baseMtime: nr.mtimeMs }); if (!wr?.relPath) throw new Error('note_write returned no relPath'); const back = await inv('note_read', { relPath: 'note-000.md' }); if (!back.content.includes(marker.trim())) throw new Error('edit not read back'); metrics.lastEditMtime = wr.newMtimeMs; };
  await step('invoke:edit', doEdit);
  const tcp = async () => { const ps1 = "$ErrorActionPreference='SilentlyContinue'; $r=$env:KP_PROBE_ROOT; $app=@(Get-Process -Name knowl-pad | ForEach-Object { $_.Id }); $web=@(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($r) -or $_.CommandLine -like '*knowl-pad.exe*') } | ForEach-Object { $_.ProcessId }); $pids=@($app)+@($web); $conns=@(Get-NetTCPConnection | Where-Object { $_.State -ne 'Listen' -and ($pids -contains $_.OwningProcess) } | ForEach-Object { [pscustomobject]@{ pid=$_.OwningProcess; remote=$_.RemoteAddress+':'+$_.RemotePort; state=$_.State } }); [pscustomobject]@{app=@($app);web=@($web);connections=$conns} | ConvertTo-Json -Depth 5 -Compress"; const { stdout } = await execFileP('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps1], { env: { ...process.env, KP_PROBE_ROOT: root }, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }); const j = JSON.parse(stdout || '{}'); return j; };
  const tcpStats = { samples: 0, errors: 0, candidateAppSamples: 0, candidateWebSamples: 0, external: [], seen: new Set() };
  const sampleTcp = async () => { try { const j = await tcp(); tcpStats.samples += 1; tcpStats.candidateAppSamples += (j.app ?? []).length ? 1 : 0; tcpStats.candidateWebSamples += (j.web ?? []).length ? 1 : 0; const cons = Array.isArray(j.connections) ? j.connections : j.connections ? [j.connections] : []; for (const c of cons) { const st = Number(c.state); if (st === 2 || st === 100) continue; if (!isLocalAddr(c.remote)) { const k = c.remote + '|' + c.state; if (!tcpStats.seen.has(k)) { tcpStats.seen.add(k); tcpStats.external.push({ at: new Date().toISOString(), remote: c.remote, pid: c.pid, state: c.state, kind: (j.app ?? []).includes(c.pid) ? 'app' : 'web' }); } } } } catch { tcpStats.errors += 1; } };
  const monitorStart = Date.now(); const endAt = monitorStart + minutes * 60_000; let cycles = 0; let lastUi = 0, lastGraph = 0, lastTag = 0, lastEdit = 0, lastTcp = 0;
  while (Date.now() < endAt) { cycles += 1; const rel = `note-${String((cycles * 7) % 100).padStart(3, '0')}.md`;
    await step('invoke:search_fulltext', async () => { const r = await inv('search_fulltext', { query: cycles % 3 === 0 ? '内容' : '极光', options: {}, page: { offset: 0, limit: 20 } }); if (!(r.total > 0)) throw new Error('empty search; queried=' + (cycles % 3 === 0 ? '内容' : '极光')); metrics.lastSearchTotal = r.total; });
    if (cycles % 5 === 1) await step('invoke:quick_open', async () => { const r = await inv('search_quick_open', { query: 'note-0', limit: 20 }); if (!r.length) throw new Error('empty quick open'); });
    if (cycles % 5 === 2) await step('invoke:tag_tree', async () => { const r = await inv('tag_tree'); if (!Array.isArray(r) || !r.length) throw new Error('empty tag tree'); });
    if (cycles % 5 === 3) await step('invoke:tag_notes', async () => { const r = await inv('tag_notes', { tagNorm: 'probe/common', includeChildren: true }); if (!r.length) throw new Error('empty tag notes'); });
    if (cycles % 5 === 4) await step('invoke:graph_local', async () => { const r = await inv('graph_local', { relPath: rel, depth: 2 }); if (!r.nodeCount) throw new Error('empty local graph'); });
    await step('invoke:note_read', async () => { const r = await inv('note_read', { relPath: rel }); if (!r.content) throw new Error('note_read empty'); });
    if (Date.now() - lastUi >= 20000) { await step('ui:search-query', async () => { try { await uiSearch(cycles % 2 ? '极光' : '内容'); } finally { await closeSearchIfOpen(); await waitFor(async () => !(await exists('[data-testid="search-panel"]')), 5000, 'search close'); } }); lastUi = Date.now(); }
    if (Date.now() - lastGraph >= 60000) { await step('ui:graph-loop', async () => { await click('[data-testid="ribbon-graph"]'); await waitFor(async () => await exists('[data-testid="graph-view"]'), 10000, 'graph view'); await waitFor(async () => /节点/.test(await ev(`document.querySelector('[data-testid="graph-stats"]')?.textContent ?? ''`)), 30000, 'graph stats'); await click('[data-testid="graph-close"]'); await waitFor(async () => !(await exists('[data-testid="graph-view"]')), 5000, 'graph close'); }); lastGraph = Date.now(); }
    if (Date.now() - lastTag >= 90000) { await step('ui:tags-loop', async () => { await click('[data-testid="ribbon-tags"]'); await waitFor(async () => await exists(tagSel), 10000, 'tag panel'); await sleep(500); await click('[data-testid="tag-panel-close"]'); await waitFor(async () => !(await exists(tagSel)), 5000, 'tag close'); }); lastTag = Date.now(); }
    if (Date.now() - lastEdit >= 30000) { await step('invoke:edit-loop', doEdit); lastEdit = Date.now(); }
    if (Date.now() - lastTcp >= 5000) { await sampleTcp(); lastTcp = Date.now(); }
    await sleep(Math.min(1000, Math.max(0, endAt - Date.now())));
  }
  await step('invoke:edit-restore', async () => { const nr = await inv('note_read', { relPath: 'note-000.md' }); await inv('note_write', { relPath: 'note-000.md', content: original, baseMtime: nr.mtimeMs }); const back = await inv('note_read', { relPath: 'note-000.md' }); if (back.content !== original) throw new Error('restore mismatch'); });
  const elapsed = Math.round((Date.now() - monitorStart) / 1000);
  const cdpExternal = external; const proxyHits = proxy.requests; const netPass = cdpExternal.length === 0 && wsUrls.length === 0 && proxyHits.length === 0 && tcpStats.external.length === 0;
  const passed = netPass && failures.length === 0 && elapsed >= Math.floor(minutes * 60) && tcpStats.samples > 0;
  const report = { date: new Date().toISOString(), probe: 'AC-SEC-03', profile: 'release exe; clean seeded profile (temporary swap of APPDATA config, restored by finally); 100 notes; proxy-forced WebView2; CDP Network + proxy capture + process TCP sampling (state 2 Listen and 100 Bound excluded)', exe, ...reportProvenance(runProv), noteCount, remoteImageCount: remoteUrls.length, monitorStartedAt: new Date(monitorStart).toISOString(), monitorEndedAt: new Date().toISOString(), elapsedSeconds: elapsed, passed, failures, opCounts, metrics, cdp: { externalRequests: cdpExternal, webSocketUrls: wsUrls, internalHttpRequestCount: internal.length }, proxyRequests: proxyHits, tcp: { samples: tcpStats.samples, errors: tcpStats.errors, candidateAppSamples: tcpStats.candidateAppSamples, candidateWebSamples: tcpStats.candidateWebSamples, external: tcpStats.external }, cycles };
  console.log(JSON.stringify(report, null, 2)); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n');
  if (!passed) process.exitCode = 1;
} catch (err) { const message = err instanceof Error ? err.stack : String(err); console.error('PROBE_FAILED: ' + message); const failedReport = { date: new Date().toISOString(), probe: 'AC-SEC-03', passed: false, error: message, ...reportProvenance(runProv) }; if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(failedReport, null, 2) + '\n'); console.log(JSON.stringify(failedReport, null, 2)); process.exitCode = 1; }
finally { await cleanup(); await sleep(600); await restoreProfile(); if (root) console.error('isolated root: ' + root); }
