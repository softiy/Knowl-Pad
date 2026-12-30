#!/usr/bin/env node
// NFR-PERF-12 diagnostic sampler: open/close real graph N times via WebView2 CDP and measure click→layoutstop.
// Debug by default; --allow-measure-build accepts a temporary release measurement build (isolated-config patch).
// Non-benchmark dev machine measurements are diagnostics, not a substitute for the formal benchmark verdict.
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectMeasurementProvenance, formatMeasurementProvenanceFailure } from './lib/measurement-provenance.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', path.join('target', 'debug', 'knowl-pad.exe')));
const notes = Number(arg('--notes', '3000'));
const iterations = Number(arg('--iterations', '30'));
const settle = Number(arg('--settle', '15000'));
const cold = argv.includes('--cold');
const jsonOut = arg('--json', '');
const purpose = arg('--purpose', '');
const rssSeriesOn = argv.includes('--rss-series');
const memorySeriesOn = argv.includes('--memory-series');
if (!existsSync(exe)) { console.error('no exe: ' + exe); process.exit(2); }
const looksDebug = /target[\\/]debug[\\/]|kp-app-debug|debug-embedded/i.test(exe);
const allowMeasureBuild = argv.includes('--allow-measure-build');
if (!looksDebug && !allowMeasureBuild) { console.error('only debug builds by default; release measurement build requires --allow-measure-build'); process.exit(2); }
if (/Program Files/i.test(exe)) { console.error('refuse installed Program Files build'); process.exit(2); }
const profile = looksDebug ? 'debug diagnostic (NOT NFR-12 verdict)' : 'release measurement build';
const runProv = collectMeasurementProvenance({ exePath: exe, argv, label: 'NFR-PERF-12 / AC-GRAPH-04 graph sampler' });
if (runProv.failed) { console.error(formatMeasurementProvenanceFailure(runProv)); process.exit(2); }
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad is already running'); process.exit(2); }
let root = ''; let child = null; let ws = null;
try {
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-m6-graph-'));
  const appExe = path.join(root, 'kp-graph-app.exe'); copyFileSync(exe, appExe);
  const config = path.join(root, 'config'); const vault = path.join(root, 'vault');
  mkdirSync(config, { recursive: true }); mkdirSync(vault, { recursive: true });
  // WebView2 用户数据目录也必须隔离：否则与同机其他 WebView2 进程共用默认目录会报
  // "Failed to create webview: WindowsError(0x800700AA 请求的资源在使用中)"（2026-12-30 实测）。
  const webviewData = path.join(root, 'webview2'); mkdirSync(webviewData, { recursive: true });
  for (let i = 0; i < notes; i += 1) {
    const name = `n-${String(i).padStart(4, '0')}.md`;
    const next = (i + 1) % notes; const next2 = (i + 2) % notes;
    writeFileSync(path.join(vault, name), `# Note ${i}\n\n[[${`n-${String(next).padStart(4, '0')}`}]] and [[n-${String(next2).padStart(4, '0')}]]\n`);
  }
  const db = new DatabaseSync(path.join(config, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1');
  db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'm6-graph-vault', Date.now(), 'trusted');
  db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1');
  db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('graph.nodeThreshold', String(notes)); db.close();
  const port = await new Promise((resolve, reject) => { const srv = createServer(); srv.once('error', reject); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, KP_CONFIG_DIR: config, WEBVIEW2_USER_DATA_FOLDER: webviewData, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*` }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || list.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable');
  const memory = argv.includes('--memory') || memorySeriesOn;
  const rss = argv.includes('--rss') || rssSeriesOn;
  const rssNow = () => { const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress"; const raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim(); const list = JSON.parse(raw || '[]'); const all = Array.isArray(list) ? list : [list]; const ids = new Set([child.pid]); let grew = true; while (grew) { grew = false; for (const p of all) { if (!ids.has(p.ProcessId) && ids.has(p.ParentProcessId)) { ids.add(p.ProcessId); grew = true; } } } let working = 0; let priv = 0; const byName = {}; for (const p of all) { if (!ids.has(p.ProcessId)) continue; working += Number(p.WorkingSetSize || 0); priv += Number(p.PrivatePageCount || 0); const k = String(p.Name || '?'); byName[k] = (byName[k] || 0) + 1; } return { rootPid: child.pid, processCount: ids.size, byName, workingSetBytes: working, privateBytes: priv }; };
  const memNow = async () => { await send('HeapProfiler.collectGarbage'); const r = await send('Performance.getMetrics'); const m = Object.fromEntries((r.result?.metrics ?? []).map((x) => [x.name, x.value])); return { jsHeapUsedBytes: Math.round(m.JSHeapUsedSize ?? 0), nodes: m.Nodes ?? 0, listeners: m.JSEventListeners ?? 0, documents: m.Documents ?? 0 }; };
  if (memory) { await send('Performance.enable'); await send('HeapProfiler.enable'); }
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error('page error: ' + JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails)); return r.result?.result?.value; };
  try { await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'workspace ready'); } catch (err) { const diag = await ev(`JSON.stringify({url:location.href, ready:document.readyState, n:document.querySelectorAll('*').length, text:(document.body?.innerText??'').slice(0,400), html:(document.body?.innerHTML??'').slice(0,300)})`); throw new Error(String(err) + ' diag=' + String(diag)); }
  console.error('workspace ready; body begins: ' + String(await ev('document.body.innerText')).slice(0, 180).replace(/\n/g, ' | '));
  await sleep(settle);
  let graphFullIpc = null;
  if (argv.includes('--graph-full-times')) {
    const n = Number(arg('--graph-full-count', '30'));
    const raw = await ev(`(async()=>{ const t=[]; for(let i=0;i<${n};i++){ const t0=performance.now(); await window.__TAURI_INTERNALS__.invoke('graph_full',{args:{limit:${notes}}}); t.push(performance.now()-t0); } return JSON.stringify(t); })()`);
    const arr = JSON.parse(raw).map((x)=>Number(x)); const so=[...arr].sort((a,b)=>a-b);
    graphFullIpc={count:n,p95Ms:Number(so[Math.ceil(so.length*0.95)-1].toFixed(1)),medianMs:Number(so[Math.floor(so.length/2)].toFixed(1)),minMs:Number(so[0].toFixed(1)),maxMs:Number(so.at(-1).toFixed(1)),budgetMs:500,samplesMs:arr.map((x)=>Number(x.toFixed(1)))};
    console.error('graph_full IPC: ' + JSON.stringify({p95Ms:graphFullIpc.p95Ms,medianMs:graphFullIpc.medianMs,maxMs:graphFullIpc.maxMs}));
  }
  await ev(`(()=>{ window.__warns=[]; const ow=console.warn; console.warn=function(...a){ window.__warns.push(a.map((x)=>String(x)).join(' ').slice(0,300)); return ow.apply(console,a); }; return true; })()`);
  let memoryBefore = null; if (memory) memoryBefore = await memNow();
  let rssBefore = null; if (rss) rssBefore = rssNow();
  const samples = []; let statsText = ''; let phases = null;
  const rssSeries = []; const memorySeries = [];
  let marks = null;
  for (let i = 0; i < iterations; i += 1) {
    if (i === 0) { await send('Profiler.enable'); await send('Profiler.start'); }
    const out = await ev(`(async()=>{ const b=document.querySelector('[data-testid="ribbon-graph"]'); if(!b) throw new Error('no ribbon graph'); performance.clearMarks('kp-graph:layoutstop'); await new Promise(r=>setTimeout(r,250)); const t0=performance.now(); b.click(); let statsAt=null,canvasAt=null; const deadline=t0+120000; while(performance.now()<deadline){ if(statsAt===null && document.querySelector('[data-testid="graph-stats"]')) statsAt=performance.now()-t0; if(canvasAt===null && document.querySelector('[data-testid="graph-canvas"]')) canvasAt=performance.now()-t0; const e=performance.getEntriesByName('kp-graph:layoutstop').at(-1); if(e && e.startTime>=t0) return {ms:e.startTime-t0, stats: document.querySelector('[data-testid="graph-stats"]')?.textContent ?? '', statsAt, canvasAt}; await new Promise(r=>setTimeout(r,20)); } throw new Error('layoutstop timeout; body='+document.body.innerText.slice(0,200)); })()`);
    if (i === 0) { marks = await ev(`JSON.stringify(performance.getEntriesByType('mark').filter((e)=>e.name.startsWith('kp-graph:')).map((e)=>({name:e.name, at:Math.round(e.startTime)})))`); }
    if (!out || typeof out.ms !== 'number') throw new Error('bad sample: ' + JSON.stringify(out));
    if (i === 0) { const p = await send('Profiler.stop'); const prof = p.result?.profile; if (prof) { const by = new Map(); for (let j=0;j<prof.samples.length;j++) by.set(prof.samples[j], (by.get(prof.samples[j]) ?? 0) + (prof.timeDeltas[j] ?? 0)); const top = [...by.entries()].map(([id, us]) => { const f=prof.nodes.find((n)=>n.id===id)?.callFrame; return { name: f?.functionName || '(anon)', us, url: (f?.url || '').split('/').pop() ?? '' }; }).sort((a,b)=>b.us-a.us).slice(0,12); console.error('CPU top: ' + JSON.stringify(top.map((x)=>[x.name, Math.round(x.us/1000), x.url]))); } }
    if (i === 0) { statsText = out.stats; phases = { statsAtMs: out.statsAt, canvasAtMs: out.canvasAt }; }
    samples.push(out.ms);
    await ev(`(async()=>{ document.querySelector('[data-testid="ribbon-graph"]')?.click(); const end=performance.now()+10000; while(performance.now()<end && document.querySelector('[data-testid="graph-canvas"]')) await new Promise(r=>setTimeout(r,50)); await new Promise(r=>setTimeout(r,300)); return true; })()`);
    if (rssSeriesOn) { const now = rssNow(); rssSeries.push({ iteration: i + 1, workingSetBytes: now.workingSetBytes, privateBytes: now.privateBytes, processCount: now.processCount, byName: now.byName }); }
    if (memorySeriesOn) { const m = await memNow(); memorySeries.push({ iteration: i + 1, jsHeapUsedBytes: m.jsHeapUsedBytes, nodes: m.nodes, listeners: m.listeners, documents: m.documents }); }
    if (cold && i < iterations - 1) {
      await send('Page.reload', { ignoreCache: true });
      await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 30000, 'reload workspace');
      await sleep(2500);
      await ev(`(()=>{ window.__warns=[]; const ow=console.warn; console.warn=function(...a){ window.__warns.push(a.map((x)=>String(x)).join(' ').slice(0,300)); return ow.apply(console,a); }; return true; })()`);
    }
  }
  let memoryAfter = null; if (memory) memoryAfter = await memNow();
  let rssAfter = null; if (rss) rssAfter = rssNow();
  console.error('page warnings: ' + await ev(`JSON.stringify({n:window.__warns.length, sample:window.__warns.slice(0,8)})`));
  if (!statsText.includes('节点 ' + notes)) throw new Error('unexpected graph stats: ' + statsText);
  const sorted = [...samples].sort((a,b)=>a-b); const p95 = sorted[Math.ceil(sorted.length*0.95)-1]; const median = sorted[Math.floor(sorted.length/2)];
  const report = { date: new Date().toISOString(), profile, mode: cold ? 'cold reload each iteration' : 'hot same page', purpose: purpose || null, notes, iterations, stats: statsText.trim(), p95Ms: Number(p95.toFixed(1)), medianMs: Number(median.toFixed(1)), minMs: Number(sorted[0].toFixed(1)), maxMs: Number(sorted.at(-1).toFixed(1)), phasesMs: phases, samplesMs: samples.map((x)=>Number(x.toFixed(1))), budgetMs: 1000, note: 'non-benchmark dev machine; CDP driver; read profile and caveat in docs before treating as verdict' };
  report.exePath = runProv.exePath; report.exeSha256 = runProv.exeSha256; report.exeBytes = runProv.exeBytes; report.codeCommit = runProv.codeCommit; report.sourceCommit = runProv.sourceCommit; report.codeDirty = runProv.codeDirty; report.measuredAt = runProv.measuredAt; report.machine = runProv.machine; report.provenance = runProv;
  if (marks) report.marks = JSON.parse(marks);
  if (graphFullIpc) report.graphFullIpc = graphFullIpc;
  if (memory) report.memory = { before: memoryBefore, after: memoryAfter, afterMinusBefore: Object.fromEntries(Object.keys(memoryAfter).map((k) => [k, memoryAfter[k] - memoryBefore[k]])) };
  if (rss) report.rss = { before: rssBefore, after: rssAfter, afterMinusBefore: { workingSetBytes: rssAfter.workingSetBytes - rssBefore.workingSetBytes, privateBytes: rssAfter.privateBytes - rssBefore.privateBytes, processCount: rssAfter.processCount - rssBefore.processCount } };
  const deltaAt = (series, n = 20, m = 40, keys = ['workingSetBytes', 'privateBytes']) => { const a = series.find((s) => s.iteration === n) ?? null; const b = series.find((s) => s.iteration === m) ?? null; if (!a || !b) return { at20: a, at40: b, delta20To40: null }; const d = {}; for (const k of keys) d[k] = b[k] - a[k]; return { at20: a, at40: b, delta20To40: d }; };
  if (rssSeriesOn) report.rssSeries = { note: '同进程内每轮关闭图谱后的进程树 RSS（Get-CimInstance）；at20/at40 为第 20/40 轮的值，delta20To40 为同进程增量；不得与两次独立运行终值相减混用', sampleEveryIteration: true, series: rssSeries, ...deltaAt(rssSeries, 20, 40, ['workingSetBytes', 'privateBytes', 'processCount']) };
  if (memorySeriesOn) report.memorySeries = { note: '同进程内每轮关闭图谱并 collectGarbage 后的 JS heap；at20/at40 为第 20/40 轮的值，delta20To40 为同进程增量', sampleEveryIteration: true, series: memorySeries, ...deltaAt(memorySeries, 20, 40, ['jsHeapUsedBytes', 'nodes', 'listeners', 'documents']) };
  console.log(JSON.stringify(report, null, 2)); if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n');
} catch (err) { console.error('SAMPLER_FAILED: ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1; }
finally { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } if (root) console.error('isolated root: ' + root); }
