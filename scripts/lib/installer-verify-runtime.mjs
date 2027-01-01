#!/usr/bin/env node
// 11.2 安装/快捷方式验收运行库：Windows PowerShell 5.1 调用、图标/快照、启动检查、卸载清理。
// 由 scripts/verify-installer-shortcut.mjs 使用；本文件不直接作为 CLI。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PRODUCT_NAME = 'Knowl Pad';
export const BINARY_NAME = 'knowl-pad.exe';
export const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
export const ROAMING_APP_DATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
export const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
export const PROGRAM_DATA = process.env.ProgramData || 'C:\\ProgramData';
export const INSTALL_DIRS = [path.join(LOCAL_APP_DATA, PRODUCT_NAME), path.join(PROGRAM_FILES, PRODUCT_NAME)];
export const START_MENU_USER = path.join(ROAMING_APP_DATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
export const START_MENU_COMMON = path.join(PROGRAM_DATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
export const SHORTCUT_DIRS = [START_MENU_USER, START_MENU_COMMON];
export const REGISTRY_ROOTS = ['HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'];
export const REAL_CONFIG_DIR = path.join(ROAMING_APP_DATA, 'com.knowlpad.desktop');
export const MSIEXEC = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe');
export const PS51_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const PS_ENV = { ...process.env, PSModulePath: [path.join(process.env.USERPROFILE || '', 'Documents', 'WindowsPowerShell', 'Modules'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsPowerShell', 'Modules'), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')].join(';') };
// 2027-01-01 实测旧包（2026-11-29 构建）的默认图标像素哈希；仅用于判据“不再是默认安装器图标”，不作为产品图标来源。
export const KNOWN_NSIS_DEFAULT_PIXEL_SHA256 = 'ff711687eb510145c51e4917170d3b0efbb93577efd21160349719a7e398a975';
export const KNOWN_MSI_DEFAULT_PIXEL_SHA256 = '0a96f5428d6a67c1bf297f7d5bfe0eecd8d755779ff8cc1d4091cb1cb2bb406c';
export const ICON_IDS = ['setup', 'product-exe', 'icon-ico', 'msi', 'nsis-installed-exe', 'nsis-shortcut-icon', 'nsis-uninstaller', 'msi-installed-exe', 'msi-shortcut-icon'];
export const LAUNCH_TIMEOUT_MS = 30000;
const WIN_HELPER_SCRIPT = path.join(ROOT, 'scripts', 'lib', 'installer-verify-windows.ps1');

export const asArray = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);
export const clip = (value, max = 2000) => { const s = String(value ?? '').trim(); return s.length > max ? s.slice(0, max) + '…' : s; };
export const logArg = (value) => { const s = String(value); return /\s/.test(s) ? '"' + s + '"' : s; };
export const samePath = (a, b) => Boolean(a && b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase());
export const underDir = (child, dir) => { const c = path.resolve(child).toLowerCase(); const d = path.resolve(dir).toLowerCase(); return c === d || c.startsWith(d + path.sep); };
export function sha256File(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
export function fileInfo(file) { if (!file || !existsSync(file)) return { path: file, exists: false }; const st = statSync(file); return { path: file, exists: true, bytes: st.size, sha256: sha256File(file), mtime: st.mtime.toISOString() }; }
export function resolveIconSource(iconLocation, targetPath) { const raw = String(iconLocation || '').trim(); const m = raw.match(/^(.*),(-?\d+)$/); const p = (m ? m[1] : raw).trim().replace(/^"|"$/g, ''); return p || targetPath || null; }
export function dirInfo(snap, dir) { return snap.installDirs.find((d) => samePath(d.path, dir)) ?? null; }
export function dirExes(snap, dir) { return asArray(dirInfo(snap, dir)?.entries).filter((e) => !e.isDirectory && /\.exe$/i.test(e.name)); }
export function shortcutAt(snap, lnkPath) { return snap.shortcuts.find((s) => samePath(s.path, lnkPath)) ?? null; }
export function isInstalledLocationProcess(p) { return Boolean(p?.executablePath && INSTALL_DIRS.some((d) => underDir(p.executablePath, d))); }

export function createContext(opts) {
  if (!existsSync(WIN_HELPER_SCRIPT)) throw new Error('缺少 PowerShell 帮助脚本：' + WIN_HELPER_SCRIPT);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'kp-installer-verify-'));
  const iconDir = path.join(path.dirname(opts.json), path.basename(opts.json).replace(/\.json$/i, '') + '-icons');
  mkdirSync(iconDir, { recursive: true });
  for (const id of ICON_IDS) rmSync(path.join(iconDir, id + '.png'), { force: true });
  return { opts, tmp, iconDir, steps: [], psSeq: 0 };
}

export function runPs(ctx, phase, name, mode, request, record = true) {
  const seq = ctx.psSeq; ctx.psSeq += 1;
  const reqPath = path.join(ctx.tmp, 'req-' + seq + '.json'); const resPath = path.join(ctx.tmp, 'res-' + seq + '.json');
  writeFileSync(reqPath, JSON.stringify(request), 'utf8');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_HELPER_SCRIPT, '-Mode', mode, '-RequestPath', reqPath, '-ResultPath', resPath];
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  const r = spawnSync(PS51_EXE, args, { encoding: 'utf8', timeout: 120000, env: PS_ENV, windowsHide: true });
  const durationMs = Date.now() - t0;
  let result = null; let error = null;
  if (r.error) error = r.error.message;
  else if (r.status !== 0) error = 'powershell exit=' + r.status + ': ' + clip(r.stderr, 800);
  else if (!existsSync(resPath)) error = 'helper 未产出结果 JSON';
  else { try { result = JSON.parse(readFileSync(resPath, 'utf8')); } catch (err) { error = '结果 JSON 解析失败：' + err.message; } }
  if (record) ctx.steps.push({ phase, name, command: [PS51_EXE, ...args].map(logArg).join(' '), args, startedAt, durationMs, exitCode: r.status, status: error ? 'fail' : 'pass', detail: { mode, error, stderr: clip(r.stderr, 800), stdout: clip(r.stdout, 400) } });
  if (error) throw new Error(name + ' 失败：' + error);
  return result;
}

export function execStep(ctx, phase, name, command, args, timeoutMs, okCodes = [0]) {
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  const durationMs = Date.now() - t0;
  const timedOut = r.error?.code === 'ETIMEDOUT';
  const status = timedOut ? 'timeout' : r.error ? 'error' : okCodes.includes(r.status) ? 'pass' : 'fail';
  const step = { phase, name, command: [command, ...args].map(logArg).join(' '), args, startedAt, durationMs, exitCode: r.status, status, detail: { stdout: clip(r.stdout), stderr: clip(r.stderr), error: r.error ? String(r.error.message) : null, timedOut } };
  ctx.steps.push(step);
  return step;
}

export function extractIcons(ctx, phase, name, items) {
  const res = runPs(ctx, phase, name, 'icons', { items: items.map((it) => ({ id: it.id, path: it.path, pngPath: path.join(ctx.iconDir, it.id + '.png') })) });
  const found = new Map(asArray(res.items).map((x) => [x.id, x]));
  const out = {};
  for (const it of items) {
    const x = { ...(found.get(it.id) ?? { id: it.id, path: it.path, ok: false, error: 'helper 未返回该图标' }) };
    if (x.pngPath && existsSync(x.pngPath)) { x.pngSha256 = sha256File(x.pngPath); x.pngBytes = statSync(x.pngPath).size; }
    out[it.id] = x;
  }
  return out;
}

export function snapshot(ctx, phase, name, { hashExes = true, record = true } = {}) {
  const res = runPs(ctx, phase, name, 'snapshot', { installDirs: INSTALL_DIRS, shortcutDirs: SHORTCUT_DIRS, registryRoots: REGISTRY_ROOTS }, record);
  const out = { installDirs: asArray(res.installDirs), shortcuts: asArray(res.shortcuts), registry: asArray(res.registry), processes: asArray(res.processes) };
  if (hashExes) for (const d of out.installDirs) for (const e of asArray(d.entries)) {
    if (!e.isDirectory && /\.exe$/i.test(e.name)) { try { e.sha256 = sha256File(e.path); } catch (err) { e.hashError = err.message; } }
  }
  return out;
}

export function existingInstallReasons(snap) {
  const reasons = [];
  for (const d of snap.installDirs) if (d.exists && asArray(d.entries).length > 0) reasons.push('安装目录非空：' + d.path);
  for (const s of snap.shortcuts) reasons.push('已存在开始菜单快捷方式：' + s.path);
  for (const r of snap.registry) reasons.push('已存在卸载注册项：' + r.hive + '\\' + r.key + ' (' + r.displayName + ')');
  for (const p of snap.processes) if (isInstalledLocationProcess(p)) reasons.push('安装目录内已有进程：pid=' + p.id + ' ' + (p.executablePath || p.name));
  return reasons;
}

export async function waitUntil(ctx, phase, label, timeoutMs, predicate, intervalMs = 500) {
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  let ok = false;
  while (Date.now() - t0 <= timeoutMs) {
    try { const snap = snapshot(ctx, phase, label + ' 轮询', { hashExes: false, record: false }); if (await predicate(snap)) { ok = true; break; } } catch { /* 瞬时失败按未就绪处理，继续轮询 */ }
    await sleep(intervalMs);
  }
  const durationMs = Date.now() - t0;
  ctx.steps.push({ phase, name: label, command: 'powershell helper snapshot（轮询，不逐次记录）', args: [], startedAt, durationMs, exitCode: ok ? 0 : 1, status: ok ? 'pass' : 'timeout', detail: { timeoutMs, ok, polled: true } });
  return { ok, durationMs };
}

export function shortcutReport(shortcut, expectedPath, icons) {
  if (!shortcut) return { found: false, expectedPath, discoveredCount: 0 };
  const iconSource = resolveIconSource(shortcut.iconLocation, shortcut.targetPath);
  return { found: true, path: shortcut.path, name: shortcut.name, targetPath: shortcut.targetPath ?? null, arguments: shortcut.arguments ?? '', workingDirectory: shortcut.workingDirectory ?? '', iconLocation: shortcut.iconLocation ?? null, iconSource, atExpectedPath: expectedPath ? samePath(shortcut.path, expectedPath) : null, target: shortcut.targetPath && existsSync(shortcut.targetPath) ? fileInfo(shortcut.targetPath) : { path: shortcut.targetPath ?? null, exists: false }, icon: icons ?? null };
}

export async function launchInstalledApp(ctx, exePath) {
  const result = { status: 'skipped', reason: null, exePath };
  const profile = path.join(ctx.tmp, 'webview-launch-profile'); mkdirSync(profile, { recursive: true });
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  let child = null; let spawnError = null; let proc = null;
  try {
    child = spawn(exePath, [], { env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile }, stdio: 'ignore', windowsHide: false });
    child.on('error', (err) => { spawnError = err.message; });
    while (Date.now() - t0 < LAUNCH_TIMEOUT_MS) {
      const snap = runPs(ctx, 'nsis', '启动检查轮询', 'processes', {}, false);
      proc = asArray(snap.processes).find((p) => p.id === child.pid || samePath(p.executablePath, exePath)) ?? null;
      if (proc && proc.mainWindowHandle > 0 && proc.mainWindowTitle) break;
      if (spawnError || (child.exitCode !== null && !proc)) break;
      await sleep(500);
    }
    result.processId = proc?.id ?? child.pid ?? null; result.processFound = Boolean(proc);
    result.windowHandle = proc?.mainWindowHandle ?? 0; result.windowTitle = proc?.mainWindowTitle ?? '';
    result.windowReady = Boolean(proc && proc.mainWindowHandle > 0 && proc.mainWindowTitle); result.responding = proc?.responding ?? null;
    result.elapsedMs = Date.now() - t0; result.spawnError = spawnError;
    result.status = result.windowReady ? 'pass' : 'fail';
    if (!result.windowReady) result.reason = spawnError ? 'spawn 失败：' + spawnError : proc ? '进程存在但未等到主窗口' : '未发现安装版进程';
  } catch (err) {
    result.status = 'fail'; result.reason = '启动检查异常：' + err.message; result.elapsedMs = Date.now() - t0;
  } finally {
    if (child && Number.isInteger(child.pid) && child.exitCode === null && !spawnError) {
      const kill = execStep(ctx, 'nsis', '关闭测试启动的安装版进程（taskkill /PID /T /F）', 'taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], 30000, [0, 128]);
      result.killExitCode = kill.exitCode;
      let alive = [];
      const killT0 = Date.now();
      while (Date.now() - killT0 < 15000) {
        try { const snap = runPs(ctx, 'nsis', '终止后轮询', 'processes', {}, false); alive = asArray(snap.processes).filter((p) => p.id === child.pid || samePath(p.executablePath, exePath)); } catch { break; }
        if (alive.length === 0) break;
        await sleep(500);
      }
      result.residualProcesses = alive.map((p) => ({ id: p.id, name: p.name, executablePath: p.executablePath }));
      if (alive.length && result.status === 'pass') { result.status = 'fail'; result.reason = '测试启动的进程未能清理'; }
    }
  }
  ctx.steps.push({ phase: 'nsis', name: '启动安装后的 exe 并等待主窗口', command: logArg(exePath), args: [], startedAt, durationMs: result.elapsedMs ?? Date.now() - t0, exitCode: result.status === 'pass' ? 0 : 1, status: result.status === 'pass' ? 'pass' : 'fail', detail: { processFound: result.processFound ?? false, processId: result.processId ?? null, windowTitle: result.windowTitle ?? '', windowHandle: result.windowHandle ?? 0, windowReady: result.windowReady ?? false, spawnError: result.spawnError ?? null, killExitCode: result.killExitCode ?? null, residualProcesses: result.residualProcesses ?? [], reason: result.reason ?? null } });
  return result;
}
