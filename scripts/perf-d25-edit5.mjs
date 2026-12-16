#!/usr/bin/env node
// NFR-PERF-13「编辑 5 篇」生命周期采样（2026-12-16，补 D-45 留下的真机项）。
//
// 与 perf-d25-lifecycle.mjs 的分工：后者采「停在 Vault 列表」的空闲态；本脚本在一次性隔离目录里
// 预置 Vault 与 global.db（vault + last_vault），启动调试构建（KP_CONFIG_DIR 隔离），用 Windows UI
// Automation 打开 5 篇并各做一次小编辑触发自动保存，最后按 D-25 进程树口径采样内存/CPU。
//
// 约束（与 lifecycle 相同）：仅 Windows + 交互桌面；只接受**调试构建**（release 忽略 KP_CONFIG_DIR，
// 会碰真实配置目录，直接拒绝）；全部落在 %TEMP% 的一次性目录；结束核对无 knowl-pad 残留。
// 用法：node scripts/perf-d25-edit5.mjs [--exe target/debug/knowl-pad.exe] [--seconds 30] [--json out.json] [--no-edit]
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const exe = path.resolve(arg('--exe', path.join('target', 'debug', 'knowl-pad.exe')));
const seconds = Number(arg('--seconds', '30'));
const jsonOut = arg('--json', '');
const doEdit = !argv.includes('--no-edit');
if (!existsSync(exe)) { console.error('❌ 找不到可执行文件：' + exe); process.exit(2); }
if (exe.includes('release')) { console.error('❌ 只接受调试构建（release 会忽略 KP_CONFIG_DIR，可能触碰真实配置）'); process.exit(2); }

const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = ps("@(Get-Process -Name knowl-pad,kp-edit5-app -ErrorAction SilentlyContinue).Count");
if (running !== '0') { console.error('❌ 已有 knowl-pad 进程在运行（' + running + ' 个）：请先退出再采样'); process.exit(2); }

// ① 一次性隔离目录：复制 exe 到 root（规避本机从 target/debug 直接启动时的临时目录权限怪癖）
const root = mkdtempSync(path.join(os.tmpdir(), 'kp-d25-edit5-'));
const config = path.join(root, 'config'); const vault = path.join(root, 'vault');
mkdirSync(config, { recursive: true }); mkdirSync(vault, { recursive: true });
const appExe = path.join(root, 'kp-edit5-app.exe'); copyFileSync(exe, appExe);
for (let i = 0; i < 12; i += 1) {
  let body = `# 笔记 ${i}\n\n`;
  for (let k = 0; k < 20; k += 1) body += `这是第 ${i} 篇的第 ${k} 段内容，用于「编辑 5 篇」内存采样。关键词：内容、检索、知识库。\n\n`;
  writeFileSync(path.join(vault, `note-${i}.md`), body + `链接：[[note-${(i + 1) % 12}]]\n\n#采样/内存\n`);
}
// ② 预置 global.db（schema v1）：vault 行 + last_vault ⇒ 首次启动直接进入工作区（无需点选 Vault）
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
console.log('隔离根目录 = ' + root);
const child = spawn(appExe, [], { env: { ...process.env, KP_CONFIG_DIR: config }, stdio: 'ignore' });
const pid = child.pid;
if (!pid) { console.error('❌ 启动失败'); process.exit(1); }
console.log('已启动：pid=' + pid + '（KP_CONFIG_DIR=' + config + '）');
for (let i = 0; i < 40; i += 1) {
  const has = ps("if (Get-Process -Id " + pid + " -ErrorAction SilentlyContinue) { (Get-Process -Id " + pid + ").MainWindowHandle -ne 0 } else { 'gone' }");
  if (has === 'gone') { console.error('❌ 应用提前退出'); process.exit(1); }
  if (has === 'True') break;
  await sleep(500);
}
await sleep(7000); // 等首次索引 + 前端首屏稳定

// ③ UIA：打开 note-0..note-4 共 5 个标签页；每篇末尾追加一行小编辑（触发自动保存）
const uia = [
  'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
  'Add-Type -AssemblyName System.Windows.Forms',
  "Add-Type @'\nusing System; using System.Runtime.InteropServices;\npublic class KpEdit5Mouse { [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e); public static void Click(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(80); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(70); mouse_event(4,0,0,0,UIntPtr.Zero); } }\n'@",
  '$proc = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
  "if (-not $proc) { 'NO_WINDOW'; exit 1 }",
  '$root = [System.Windows.Automation.AutomationElement]::RootElement',
  "$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)",
  "$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)",
  "$ws = New-Object -ComObject WScript.Shell",
  'foreach ($i in 0..4) {',
  "  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)",
  "  $el = $null; for ($k = 0; $k -lt $all.Count; $k++) { $e = $all.Item($k); if ($e.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and $e.Current.Name -eq ('note-' + $i + '.md')) { $el = $e; break } }",
  "  if (-not $el) { Write-Output ('MISSING note-' + $i); continue }",
  "  $r = $el.Current.BoundingRectangle; [KpEdit5Mouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)); Start-Sleep -Milliseconds 1500",
  '  if (' + (doEdit ? '$true' : '$false') + ') {',
  '    $ws.AppActivate($proc.Id) | Out-Null; Start-Sleep -Milliseconds 300',
  "    [System.Windows.Forms.SendKeys]::SendWait('{END}'); Start-Sleep -Milliseconds 200",
  "    [System.Windows.Forms.SendKeys]::SendWait(' z{ENTER}'); Start-Sleep -Milliseconds 400",
  "    [System.Windows.Forms.SendKeys]::SendWait('edit-marker-' + $i); Start-Sleep -Milliseconds 1200",
  '  }',
  '}',
  'Start-Sleep -Seconds 3',
  "$tabs = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)))",
  "Write-Output ('TABS=' + $tabs.Count)",
  "for ($i = 0; $i -lt $tabs.Count; $i++) { Write-Output ('TAB ' + $tabs.Item($i).Current.Name) }",
].join('\n');
const psFile = path.join(root, 'uia.ps1'); writeFileSync(psFile, uia);
const uiaOut = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile], { encoding: 'utf8' });
const tabs = uiaOut.split(/\r?\n/).filter((l) => l.startsWith('TAB ')).map((l) => l.slice(4));
for (const l of uiaOut.split(/\r?\n/).filter((l) => l.startsWith('MISSING') || l.startsWith('TABS='))) console.log(l);
console.log('已打开标签页：' + tabs.length + ' ' + JSON.stringify(tabs));
if (tabs.length < 5) { console.error('❌ 未打开 5 个标签页，采样中止'); try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ } process.exit(1); }

// ④ 采样（同一套 D25 进程树口径）
const sample = execFileSync(process.execPath, [path.join('scripts', 'sample-process.mjs'), '--pid', String(pid), '--seconds', String(seconds), '--interval', '1', '--tree'], { encoding: 'utf8' });
const lines = sample.split(/\r?\n/).filter((l) => l.startsWith('D25 '));
for (const l of lines) console.log(l);

// ⑤ 退出并核对无残留
try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
await sleep(1500);
const leftovers = ps("@(Get-Process -Name kp-edit5-app,knowl-pad -ErrorAction SilentlyContinue).Count");
console.log('进程核对：残留 kp-edit5-app/knowl-pad 进程数 = ' + leftovers);
if (leftovers !== '0') { console.error('❌ 采样结束后仍有残留进程'); process.exit(1); }
if (jsonOut) { writeFileSync(jsonOut, JSON.stringify({ exe, seconds, edited: doEdit, isolatedRoot: root, tabs, samples: lines }, null, 2) + '\n'); console.log('已写 ' + jsonOut); }

// ⑥ 判定：内存平台档（D-45 budget_windows）与原标准档都打印；空闲 CPU < 1%
const budgets = JSON.parse(readFileSync(new URL('../perf/d25-budgets.json', import.meta.url), 'utf8'));
const memSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-13-memory') ?? {};
const cpuSpec = budgets.budgets.find((b) => b.id === 'NFR-PERF-14-idle-cpu') ?? {};
const platformMb = Number(memSpec.budget_windows ?? 500); const prdMb = Number(memSpec.budget?.standard ?? 300);
const memLine = lines.find((l) => l.includes('NFR-PERF-13-memory')); const cpuLine = lines.find((l) => l.includes('NFR-PERF-14-idle-cpu'));
const mb = memLine ? Number(/mb=([0-9.]+)/.exec(memLine)[1]) : NaN;
const pct = cpuLine ? Number(/percent=([0-9.]+)/.exec(cpuLine)[1]) : NaN;
const cpuBudget = Number(cpuSpec.budget?.standard ?? 1);
console.log('机器前提：cpus=' + os.cpus().length + ' platform=' + process.platform + ' exe=' + exe);
console.log('判定（Windows 平台档，勘误 D-45，预算 ' + platformMb + ' MB）：' + mb.toFixed(1) + ' MB → ' + (mb < platformMb ? '✅ 达标' : '❌ 超预算'));
console.log('判定（PRD 原标准档，预算 ' + prdMb + ' MB）：' + mb.toFixed(1) + ' MB → ' + (mb < prdMb ? '✅ 达标' : '❌ 不达标（原口径仍未达标）'));
console.log('判定（NFR-PERF-14，预算 ' + cpuBudget + ' %）：' + pct.toFixed(3) + ' % → ' + (pct < cpuBudget ? '✅ 达标' : '❌ 超预算'));
console.log('止点：已打开并编辑 5 篇（5 个标签页）；采样为启动后稳定态；只覆盖内存/CPU，不覆盖 UI 延迟。');