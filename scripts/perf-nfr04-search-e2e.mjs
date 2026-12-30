#!/usr/bin/env node
// NFR-PERF-04 端到端测量（2026-12-30）：真实 WebView2 窗口 + CDP 驱动搜索 UI，测「输入停顿（防抖结束）→
// 搜索结果 DOM 呈现」；同时拆出 IPC 往返（含后端）与前端渲染两段。起点取前端调用 search_fulltext 的时刻
// （即 200ms 防抖结束之后），止点取结果 DOM 已更新并完成两次 rAF（呈现）的时刻。
//
// 与 perf_d25_tests::d25_nfr_perf_04_search 的分工：后者是后端命令入口下界（不含 IPC/前端渲染）；
// 本脚本是其上层的端到端诊断。D-49：NFR 判定以 release 为准；默认只接受调试构建（KP_CONFIG_DIR 隔离），
// release 测量构建须显式 --allow-measure-build（仅临时打 KP_CONFIG_DIR 补丁，勿用产品 release）。
//
// 用法：node scripts/perf-nfr04-search-e2e.mjs [--exe target/debug/knowl-pad.exe] [--notes 3000] [--samples 30]
//        [--settle 8000] [--json out.json] [--allow-measure-build] [--browser-args '...']
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectMeasurementProvenance, formatMeasurementProvenanceFailure } from './lib/measurement-provenance.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', path.join('target', 'debug', 'knowl-pad.exe')));
const notes = Number(arg('--notes', '3000'));
const samples = Number(arg('--samples', '30'));
const settle = Number(arg('--settle', '8000'));
const jsonOut = arg('--json', '');
const browserArgs = arg('--browser-args', '');
const keep = argv.includes('--keep');
if (!existsSync(exe)) { console.error('no exe: ' + exe); process.exit(2); }
const looksDebug = /target[\\/]debug[\\/]|kp-app-debug|debug-embedded/i.test(exe);
const allowMeasureBuild = argv.includes('--allow-measure-build');
if (/Program Files/i.test(exe)) { console.error('refuse installed Program Files build'); process.exit(2); }
if (!looksDebug && !allowMeasureBuild) { console.error('only debug builds by default; release measurement build requires --allow-measure-build'); process.exit(2); }
const profile = looksDebug ? 'debug diagnostic (NOT NFR-PERF-04 verdict)' : 'release measurement build';
const runProv = collectMeasurementProvenance({ exePath: exe, argv, label: 'NFR-PERF-04 search UI end-to-end' });
if (runProv.failed) { console.error(formatMeasurementProvenanceFailure(runProv)); process.exit(2); }
const budgets = JSON.parse(readFileSync('perf/d25-budgets.json', 'utf8'));
const budgetSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-04-search') ?? {};
const standardBudgetMs = Number(budgetSpec.budget?.standard ?? 100);

const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (ps("@(Get-Process -Name knowl-pad -ErrorAction SilentlyContinue).Count") !== '0') { console.error('knowl-pad is already running'); process.exit(2); }
let root = ''; let child = null; let ws = null;
try {
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-nfr04-search-'));
  const appExe = path.join(root, 'kp-search-app.exe'); copyFileSync(exe, appExe);
  const config = path.join(root, 'config'); const vault = path.join(root, 'vault'); const webviewData = path.join(root, 'webview2');
  mkdirSync(config, { recursive: true }); mkdirSync(vault, { recursive: true }); mkdirSync(webviewData, { recursive: true });
  const dirCount = Math.max(1, Math.min(50, Math.ceil(notes / 60)));
  for (let i = 0; i < notes; i += 1) {
    const d = path.join(vault, `d${i % dirCount}`); if (i < dirCount) mkdirSync(d, { recursive: true });
    let body = `# 笔记 ${i}\n\n`;
    const line = `内容 通用词 笔记${i} 与 [[笔记 ${(i * 7 + 3) % notes}]] 的正文；用于 NFR-PERF-04 端到端搜索测量。\n`;
    while (Buffer.byteLength(body, 'utf8') < 2048) body += line;
    if (i === Math.floor(notes / 2)) body += '\n星河独有\n';
    writeFileSync(path.join(d, `note-${i}.md`), body);
    if (i % 20 < 3) writeFileSync(path.join(d, `attach-${i}.png`), Buffer.alloc(1024, i % 251));
  }
  const db = new DatabaseSync(path.join(config, 'global.db'));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted'); CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));");
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1');
  db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'nfr04-search-vault', Date.now(), 'trusted');
  db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1'); db.close();
  const port = await new Promise((resolve, reject) => { const srv = createServer(); srv.once('error', reject); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, KP_CONFIG_DIR: config, WEBVIEW2_USER_DATA_FOLDER: webviewData, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: (`--remote-debugging-port=${port} --remote-allow-origins=* ${browserArgs}`).trim() }, stdio: 'ignore' });
  const waitFor = async (fn, ms, label) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(200); } throw new Error('timeout: ' + label); };
  const page = await waitFor(async () => { const ls = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); return ls.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url)) || ls.find((t) => t.type === 'page'); }, 30000, 'cdp page');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page error: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result?.value; };
  await send('Runtime.enable');
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="workspace-vault-name"]')`), 60000, 'workspace ready');
  await waitFor(async () => (await ev(`window.__TAURI_INTERNALS__.invoke('index_status')`))?.ready === true, 120000, 'index ready');
  // 打开搜索面板（懒加载 chunk 加载完成后再热身；NFR-PERF-04 的起点是防抖结束，不含面板首次加载）
  await ev(`(() => { const b = document.querySelector('[data-testid="ribbon-search"]'); if (!b) throw new Error('no ribbon-search'); b.click(); return true; })()`);
  await waitFor(async () => await ev(`!!document.querySelector('[data-testid="search-panel"]')`), 10000, 'search panel');
  await sleep(1000);
  const sampleQuery = async (query, expectedTotal) => ev(`(async () => {
    const input = document.querySelector('[data-testid="search-input"]'); if (!input) throw new Error('no search input');
    // window.__TAURI_INTERNALS__.invoke 由 Tauri 定义为不可写/不可配置（实测 writable:false, configurable:false），
    // 因此不劫持 invoke；改用 MutationObserver 观测 search-loading 节点的出现——它在防抖定时器到点、
    // runFulltext 置 loading=true 后由 Vue 在同一微任务 flush 写入 DOM，作为「防抖结束」的可观测起点。
    const hasLoading = () => !!document.querySelector('[data-testid="search-loading"]');
    let loadingAt = null; let loadingRemovedAt = null;
    const obs = new MutationObserver(() => {
      if (loadingAt === null && hasLoading()) loadingAt = performance.now();
      else if (loadingAt !== null && loadingRemovedAt === null && !hasLoading()) loadingRemovedAt = performance.now();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const deadline = performance.now() + 20000;
    const inputT = performance.now();
    setter.call(input, ${JSON.stringify(query)}); input.dispatchEvent(new Event('input', { bubbles: true }));
    try {
      while (performance.now() < deadline) {
        if (loadingAt !== null && !hasLoading()) {
          // 等 loading 消失（Vue 已把新响应写入 DOM）再等两帧 rAF（呈现）
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const totalText = (document.querySelector('[data-testid="search-total"]')?.textContent ?? '').trim();
          const resultCount = document.querySelectorAll('[data-testid="search-result"]').length;
          if (totalText.includes('共 ' + ${expectedTotal} + ' 条') && (${expectedTotal} === 0 || resultCount > 0)) {
            const domAt = performance.now();
            return { query: ${JSON.stringify(query)}, expectedTotal: ${expectedTotal}, totalText, resultCount, loadingAt, loadingRemovedAt, e2eMs: +(domAt - loadingAt).toFixed(1), inputToDomMs: +(domAt - inputT).toFixed(1), debounceWaitMs: +(loadingAt - inputT).toFixed(1), loadingToRemovedMs: loadingRemovedAt === null ? null : +(loadingRemovedAt - loadingAt).toFixed(1), removedToDomMs: loadingRemovedAt === null ? null : +(domAt - loadingRemovedAt).toFixed(1) };
          }
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('search sample timeout query=' + ${JSON.stringify(query)} + ' totalText=' + (document.querySelector('[data-testid="search-total"]')?.textContent ?? '') + ' loadingAt=' + loadingAt);
    } finally { obs.disconnect(); }
  })()`);
  // 索引正确性检查（走同一命令入口，不计入样本）：宽查询应命中全部笔记，窄查询应命中 1 篇
  const wideWarm = await sampleQuery('内容', notes);
  const narrowWarm = await sampleQuery('星河独有', 1);
  await sleep(settle);
  const wideSamples = []; const narrowSamples = [];
  for (let i = 0; i < samples; i += 1) { wideSamples.push(await sampleQuery('内容', notes)); if (i < 10) narrowSamples.push(await sampleQuery('星河独有', 1)); }
  const stats = (arr, key) => { const xs = arr.map((x) => x[key]).filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!xs.length) return null; const pick = (q) => xs[Math.min(xs.length - 1, Math.max(0, Math.ceil(xs.length * q) - 1))]; return { n: xs.length, min: xs[0], p50: pick(0.5), p95: pick(0.95), max: xs[xs.length - 1], mean: +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) }; };
  const summary = { wide: { e2eMs: stats(wideSamples, 'e2eMs'), inputToDomMs: stats(wideSamples, 'inputToDomMs'), debounceWaitMs: stats(wideSamples, 'debounceWaitMs'), removedToDomMs: stats(wideSamples, 'removedToDomMs') }, narrow: { e2eMs: stats(narrowSamples, 'e2eMs'), inputToDomMs: stats(narrowSamples, 'inputToDomMs'), debounceWaitMs: stats(narrowSamples, 'debounceWaitMs') } };
  const wideP95 = summary.wide.e2eMs?.p95 ?? null;
  const releaseVerdict = profile.startsWith('release') && wideP95 !== null ? { standardP95UnderBudget: wideP95 <= standardBudgetMs, p95Ms: wideP95, budgetMs: standardBudgetMs, note: '还须确认机器为基准机/同档机并记录机器档案；正式判定按 D-49 以 release 为准' } : null;
  const backendSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-04-search') ?? {};
  const report = {
    probe: 'NFR-PERF-04 全文搜索端到端（CDP WebView2 真机 UI）',
    date: new Date().toISOString(),
    profile,
    purpose: 'input pause (debounce end) -> search result DOM presented; includes IPC/backend + frontend render',
    notes, dirCount, samples, settleMs: settle,
    queries: { wide: { query: '内容', expectedTotal: notes }, narrow: { query: '星河独有', expectedTotal: 1 } },
    budgetsMs: { standard: standardBudgetMs, large: budgetSpec.budget?.large ?? null, stress: budgetSpec.budget?.stress ?? null },
    definition: { start: '200ms 防抖结束（以 search-loading 节点出现为可观测起点：runFulltext 置 loading=true 后 Vue 同微任务 flush 写入 DOM，误差 <1ms）', end: '搜索结果 DOM 更新完成并经过两次 requestAnimationFrame（呈现）', includes: ['IPC 往返', '后端 search_fulltext_impl', '前端响应式更新与 DOM 渲染'], excludes: ['输入法/按键延迟', '200ms 防抖等待（debounceWaitMs 另记，不含在 e2eMs 内）'], note: 'window.__TAURI_INTERNALS__.invoke 由 Tauri 定义为不可写/不可配置，无法在页面内劫持 invoke 起点；改用 search-loading 的 MutationObserver 起点，口径透明可复算' },
    warmup: { wide: wideWarm, narrow: narrowWarm },
    summary,
    verdict: releaseVerdict,
    verdictNote: profile.startsWith('debug') ? 'debug 诊断；按 D-49 不得作为 NFR-PERF-04 达标判定，判定须用 release 测量构建复测' : 'release 测量构建；以 wide e2eMs.p95 对 standard 预算判定，并须记录机器为基准机/同档机',
    formalAssessment: {
      receiverIfNotReleaseMeasured: 'M9 发布前基准/同档机复测',
      criteria: 'release 测量构建；standard 档 3000 篇 wide 查询 e2e P95 < 100ms；large 档 P95 < 200ms；stress 档 P95 < 500ms；记录 exe/commit/dirty/measuredAt/machine，并可用 --expect-exe-sha256/--expect-commit 强制校验 provenance',
      existingBackendLowerBound: { source: 'src-tauri/src/perf_d25_tests.rs::d25_nfr_perf_04_search + perf/d25-budgets.json NFR-PERF-04-search', owning: backendSpec.owning ?? null, scope: backendSpec.scope ?? null, documentedReleaseSameTier: '2026-12-16 release 同档机：standard 6ms / large 62ms（命中 20,000）/ stress 108ms', caveat: '仅后端命令入口下界，不含 IPC 往返与前端渲染；不是端到端判定' },
      note: '本脚本的 debug 运行只证明端到端路径可测并给出量级；正式达标判定仍须 release 测量构建复测。',
    },
    samplesDetail: { wide: wideSamples, narrow: narrowSamples },
    caveat: '非基准机（AMD Ryzen 7 8845HS 8C/16T、64GB、NVMe）；CDP 远程调试端口开销计入；结果仅供端到端口径诊断与后续正式复测对照。',
    exePath: runProv.exePath, exeSha256: runProv.exeSha256, exeBytes: runProv.exeBytes, codeCommit: runProv.codeCommit, sourceCommit: runProv.sourceCommit, codeDirty: runProv.codeDirty, measuredAt: runProv.measuredAt, machine: runProv.machine, provenance: runProv,
  };
  console.log(JSON.stringify(report, null, 2));
  if (jsonOut) writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + '\n');
  if (releaseVerdict && releaseVerdict.standardP95UnderBudget === false) process.exitCode = 1;
} catch (err) { console.error('SAMPLER_FAILED: ' + (err instanceof Error ? err.message : String(err))); process.exitCode = 1; }
finally { try { ws?.close(); } catch { /* closed */ } if (child?.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* exited */ } } if (root && !keep) { try { rmSync(root, { recursive: true, force: true }); } catch { /* cleanup best effort */ } } else if (root) console.error('isolated root: ' + root); }
