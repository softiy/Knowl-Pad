#!/usr/bin/env node
// NFR-PERF-13「编辑 5 篇」生命周期采样（2026-12-16；修订：真实编辑并经落盘校验）。
//
// 与 perf-d25-lifecycle.mjs 分工：后者采「停在 Vault 列表」空闲态；本脚本在一次性隔离目录预置**标准档 3000 篇（≥2KB/篇、50 目录、15% 附件）**
// Vault 与 global.db（vault + last_vault），启动构建（KP_CONFIG_DIR 隔离；嵌入生产前端），通过 WebView2 **CDP**（DevTools 协议，非 UIA；
// UIA 枚举 DOM 会激活无障碍树，实测抬高约 19–20MB，D-53）打开 5 个标签页，在编辑器内键入 `edit-marker-N` 触发自动保存，
// **逐文件校验落盘**，再按 D-25 进程树口径采样 30s；结束强制清理并核对无残留。
// 测量驱动说明：remote-debugging 端口/额外进程开销计入采样（偏保守）；release 精确值用临时测量构建（见证据 §11/D-53）。
//
// 约束：仅 Windows + 交互桌面；**默认只接受调试构建**（release 忽略 KP_CONFIG_DIR，会碰真实配置）；
// release 测量构建（仅临时打 KP_CONFIG_DIR 补丁、不入库）必须显式 `--allow-measure-build`；Program Files 安装版一律拒绝。
// 启动后必须看到隔离配置目录里出现 logs/（应用日志）与 global.db-wal 变化，否则判定隔离未生效并中止（不采样）。
// 用法：node scripts/perf-d25-edit5.mjs [--exe target/debug/knowl-pad.exe] [--allow-measure-build] [--notes 3000] [--seconds 30] [--settle 12] [--tabs 5] [--json out.json] [--browser-args '...'] [--no-edit] [--keep]
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { driveEdit5 } from './lib/perf-d25-edit5-cdp.mjs';
import { collectMeasurementProvenance, formatMeasurementProvenanceFailure } from './lib/measurement-provenance.mjs';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', path.join('target', 'debug', 'knowl-pad.exe')));
const notes = Number(arg('--notes', '3000'));
const seconds = Number(arg('--seconds', '30'));
const settle = Number(arg('--settle', '12'));
const tabCount = Number(arg('--tabs', '5'));
const jsonOut = arg('--json', '');
const doEdit = !argv.includes('--no-edit');
const keep = argv.includes('--keep');
const browserArgs = arg('--browser-args', ''); // 仅测量诊断：追加 WebView2 参数（产品默认由 tauri.conf.json additionalBrowserArgs 控制）
if (!existsSync(exe)) { console.error('❌ 找不到可执行文件：' + exe); process.exit(2); }
const allowMeasureBuild = argv.includes('--allow-measure-build');
if (/Program Files/i.test(exe)) { console.error('❌ 拒绝 Program Files 下的安装版 release（会忽略 KP_CONFIG_DIR，可能触碰真实配置）'); process.exit(2); }
const looksDebugBuild = /target[\\/]debug[\\/]|kp-app-debug|debug-embedded/i.test(exe);
if (!looksDebugBuild && !allowMeasureBuild) { console.error('❌ 默认只接受调试构建；release 测量构建须显式 --allow-measure-build（先确认已打临时 KP_CONFIG_DIR 补丁，勿用产品 release）'); process.exit(2); }
const runProv = collectMeasurementProvenance({ exePath: exe, argv, label: 'NFR-PERF-13/14 edit5' });
if (runProv.failed) { console.error('❌ ' + formatMeasurementProvenanceFailure(runProv)); process.exit(2); }

const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = ps("@(Get-Process -Name knowl-pad,kp-edit5-app -ErrorAction SilentlyContinue).Count");
if (running !== '0') { console.error('❌ 已有 knowl-pad 进程在运行（' + running + ' 个）：请先退出再采样'); process.exit(2); }

let root = ''; let appExe = ''; let child = null;
const descendantsOf = (pid) => {
  try {
    const raw = ps("$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId; $ids=@(" + pid + "); for ($k=0; $k -lt 8; $k++) { $new=@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); if ($new.Count -eq 0) { break }; $ids += $new }; ($ids | Where-Object { $_ -ne " + pid + " }) -join ',' ");
    return raw ? raw.split(',').filter(Boolean) : [];
  } catch { return []; }
};
const killApp = () => {
  if (!child || child.exitCode !== null) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
};
try {
  // ① 一次性隔离目录（复制 exe 到 root，规避本机从 target/debug 启动时的临时目录权限怪癖）
  root = mkdtempSync(path.join(os.tmpdir(), 'kp-d25-edit5-'));
  const config = path.join(root, 'config'); const vault = path.join(root, 'vault');
  mkdirSync(config, { recursive: true }); mkdirSync(vault, { recursive: true });
  appExe = path.join(root, 'kp-edit5-app.exe'); copyFileSync(exe, appExe);
  // 与 gen-fixture-vault --tier standard 同构：notes 篇 × ≥2KB、50 目录、15% 附件（非扁平根目录）。
  const dirCount = Math.max(1, Math.min(50, Math.ceil(notes / 60)));
  const targets = Array.from({ length: Math.min(tabCount, notes) }, (_, i) => {
    const idx = i * dirCount; // 同一目录 d0 下的前 N 篇（i*dirCount < notes 时都在 d0）
    return { name: `note-${idx}.md`, rel: `d${idx % dirCount}/note-${idx}.md`, marker: `edit-marker-${i}` };
  });
  for (let i = 0; i < notes; i += 1) {
    const d = path.join(vault, `d${i % dirCount}`);
    if (i < dirCount) mkdirSync(d, { recursive: true });
    const head = `---\ntags: [a, b/c]\naliases: [x${i}]\n---\n\n# 笔记 ${i}\n\n`;
    const line = `内容 ${i} 与 [[笔记 ${(i * 7 + 3) % notes}]] 以及 #标签/${i % 20}；用于「编辑 5 篇」内存采样的标准档正文。\n`;
    let body = head;
    while (Buffer.byteLength(body, 'utf8') < 2048) body += line; // 与 gen-fixture-vault 同口径：≥2KB/篇
    writeFileSync(path.join(d, `note-${i}.md`), body);
    if (i % 20 < 3) writeFileSync(path.join(d, `attach-${i}.png`), Buffer.alloc(1024 + (i % 5) * 512, i % 251)); // 15% 附件
  }
  // ② 预置 global.db（schema v1）：vault + last_vault ⇒ 首次启动直接进入工作区
  {
    const db = new DatabaseSync(path.join(config, 'global.db'));
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE vault (id INTEGER PRIMARY KEY, abs_path TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, last_opened INTEGER, pinned INTEGER NOT NULL DEFAULT 0, trust_level TEXT NOT NULL DEFAULT 'trusted');
      CREATE TABLE preference (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE vault_state (vault_id INTEGER NOT NULL REFERENCES vault(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (vault_id, key));`);
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('schema_version', '1');
    db.prepare('INSERT INTO vault(abs_path,display_name,last_opened,pinned,trust_level) VALUES(?,?,?,0,?)').run(vault, 'edit5-vault', Date.now(), 'trusted');
    db.prepare('INSERT INTO preference(key,value) VALUES(?,?)').run('vault.last_opened', '1');
    db.close();
  }
  console.log('隔离根目录 = ' + root + '（标准档：notes=' + notes + ' / ≥2KB / dirs=' + dirCount + ' / 15% 附件；目标=' + targets.map((t) => t.name).join(',') + '）');
  // 端口：先取一个空闲端口给 WebView2 remote debugging（仅测量用；不改变产品）
  const port = await new Promise((resolve, reject) => { const srv = createServer(); srv.once('error', reject); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
  child = spawn(appExe, [], { env: { ...process.env, KP_CONFIG_DIR: config, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: ('--remote-debugging-port=' + port + ' --remote-allow-origins=* ' + browserArgs).trim() }, stdio: 'ignore' });
  const pid = child.pid;
  if (!pid) throw new Error('启动失败');
  console.log('已启动：pid=' + pid + '（KP_CONFIG_DIR=' + config + '）');
  // 隔离生效校验：debug 构建会在隔离配置目录初始化 logs/ 与 global.db-wal；release 不会（会写真实配置）。
  let isolated = false;
  for (let i = 0; i < 30; i += 1) {
    if (existsSync(path.join(config, 'logs')) && readdirSync(config).some((f) => f.startsWith('global.db-wal'))) { isolated = true; break; }
    if (child.exitCode !== null) throw new Error('应用提前退出（exit=' + child.exitCode + '）');
    await sleep(500);
  }
  if (!isolated) throw new Error('隔离未生效：隔离配置目录未出现 logs/ 或 global.db-wal（不是调试构建？已中止，未采样）');
  for (let i = 0; i < 40; i += 1) {
    const mw = ps("if (Get-Process -Id " + pid + " -ErrorAction SilentlyContinue) { (Get-Process -Id " + pid + ").MainWindowHandle -ne 0 } else { 'gone' }");
    if (mw === 'gone') throw new Error('应用提前退出');
    if (mw === 'True') break;
    await sleep(500);
  }
  await sleep(12000); // 等 3000 篇首次索引（debug 壳约 4–6s）+ 前端首屏稳定

  // ③ CDP：打开 note-0..note-4；点击编辑器在末尾键入 marker 并等自动保存（1000ms 防抖）
  const { tabs } = await driveEdit5({ port, targets, doEdit });
  console.log('标签页：' + tabs.length + ' ' + JSON.stringify(tabs));
  if (tabs.length !== targets.length) throw new Error('未打开 ' + targets.length + ' 个标签页（实际 ' + tabs.length + '）');
  let editVerified = !doEdit;
  if (doEdit) {
    editVerified = true;
    for (let i = 0; i < targets.length; i += 1) {
      const content = readFileSync(path.join(vault, targets[i].rel), 'utf8');
      if (!content.includes(targets[i].marker)) { editVerified = false; console.error('❌ ' + targets[i].rel + ' 未落盘 ' + targets[i].marker + '（自动保存未完成？）'); }
    }
    if (!editVerified) throw new Error('编辑未全部落盘，采样中止（不把未编辑当已编辑）');
    console.log('落盘校验：' + targets.map((t) => t.rel + '←' + t.marker).join(', ') + ' ✅');
  }

  // 等自动保存/增量索引/WebView GC 稳定，再进入常驻内存采样窗口（NFR-PERF-13 是常驻值，不是操作瞬间峰值）
  await sleep(settle * 1000);

  // ④ 采样（同一套 D25 进程树口径）
  const sample = execFileSync(process.execPath, [path.join('scripts', 'sample-process.mjs'), '--pid', String(pid), '--seconds', String(seconds), '--interval', '1', '--tree'], { encoding: 'utf8' });
  const lines = sample.split(/\r?\n/).filter((l) => l.startsWith('D25 '));
  for (const l of lines) console.log(l);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ driver: 'cdp', exe, allowMeasureBuild, browserArgs, notes, dirCount, seconds, settle, tabsRequested: tabCount, targets: targets.map((t) => t.rel), edited: doEdit, editVerified, isolatedRoot: root, tabs, samples: lines, exePath: runProv.exePath, exeSha256: runProv.exeSha256, exeBytes: runProv.exeBytes, codeCommit: runProv.codeCommit, sourceCommit: runProv.sourceCommit, codeDirty: runProv.codeDirty, measuredAt: runProv.measuredAt, machine: runProv.machine, provenance: runProv }, null, 2) + '\n');

  // ⑤ 判定：内存平台档（D-45）与原标准档都打印；CPU < 1%
  const budgets = JSON.parse(readFileSync(new URL('../perf/d25-budgets.json', import.meta.url), 'utf8'));
  const memSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-13-memory') ?? {}; const cpuSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-14-idle-cpu') ?? {};
  const platformMb = Number(memSpec.budget_windows ?? 500); const prdMb = Number(memSpec.budget?.standard ?? 300); const cpuBudget = Number(cpuSpec.budget?.standard ?? 1);
  const memLine = lines.find((l) => l.includes('NFR-PERF-13-memory')); const cpuLine = lines.find((l) => l.includes('NFR-PERF-14-idle-cpu'));
  const mb = memLine ? Number(/mb=([0-9.]+)/.exec(memLine)[1]) : NaN; const peak = memLine ? Number(/peak_mb=([0-9.]+)/.exec(memLine)[1]) : NaN; const pct = cpuLine ? Number(/percent=([0-9.]+)/.exec(cpuLine)[1]) : NaN;
  console.log('机器前提：cpus=' + os.cpus().length + ' platform=' + process.platform + ' notes=' + notes + ' exe=' + exe);
  const platformOk = mb < platformMb && peak < platformMb;
  console.log('判定（Windows 平台档，勘误 D-45，预算 ' + platformMb + ' MB，末次与峰值均须低于预算）：末次 ' + mb.toFixed(1) + ' / 峰值 ' + peak.toFixed(1) + ' MB → ' + (platformOk ? '✅ 达标' : '❌ 超预算/边界（峰值或末次超预算）'));
  console.log('判定（PRD 原标准档，预算 ' + prdMb + ' MB）：' + mb.toFixed(1) + ' MB → ' + (mb < prdMb ? '✅ 达标' : '❌ 不达标（原口径仍未达标）'));
  console.log('判定（NFR-PERF-14，预算 ' + cpuBudget + ' %）：' + pct.toFixed(3) + ' % → ' + (pct < cpuBudget ? '✅ 达标' : '❌ 超预算'));
  console.log('止点：' + (doEdit ? '已打开并编辑 ' + targets.length + ' 篇（落盘校验通过）' : '已打开 ' + targets.length + ' 篇（未编辑）') + '；CDP 驱动（远程调试开销计入）；' + notes + ' 篇 / ' + dirCount + ' 目录 / ≥2KB / 15% 附件标准档 Vault；隔离配置（KP_CONFIG_DIR 生效已校验）；构建类型由 --exe 决定（release 测量构建需 --allow-measure-build，debug 壳原生隔离）；不覆盖 UI 延迟。');
} catch (err) {
  console.error('❌ ' + (err && err.message ? err.message : err));
  process.exitCode = 1;
} finally {
  let desc = [];
  try { if (child && child.exitCode === null) desc = descendantsOf(child.pid); } catch { /* 尽力而为 */ }
  killApp();
  await sleep(1500);
  const leftovers = ps("@(Get-Process -Name kp-edit5-app,knowl-pad -ErrorAction SilentlyContinue).Count");
  const descAlive = desc.filter((q) => ps("if (Get-Process -Id " + q + " -ErrorAction SilentlyContinue) { '1' } else { '0' }") === '1');
  console.log('进程核对：残留 kp-edit5-app/knowl-pad 进程数 = ' + leftovers + '；本应用后代进程残留 = ' + descAlive.length + (descAlive.length ? ' (' + descAlive.join(',') + ')' : ''));
  if (leftovers !== '0' || descAlive.length) process.exitCode = 1;
  if (root && !keep) { try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } }
}
