// 11.2 安装验收清理：卸载、等待清理、仅对本次安装残留做兜底删除，并保留真实用户配置目录。
import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { REAL_CONFIG_DIR, PRODUCT_NAME, SHORTCUT_DIRS, MSIEXEC, asArray, dirInfo, dirExes, snapshot, waitUntil, execStep, underDir } from './installer-verify-runtime.mjs';

function hasInstallArtifacts(snap, preflight) {
  for (const d of snap.installDirs) {
    const before = dirInfo(preflight, d.path);
    if (d.exists && !before?.exists) return true;
    if (asArray(d.entries).length > asArray(before?.entries).length) return true;
  }
  return snap.shortcuts.length > preflight.shortcuts.length || snap.registry.length > preflight.registry.length;
}

function phaseIsClean(snap, state) {
  if (state.targetDir && dirExes(snap, state.targetDir).length > 0) return false;
  const related = snap.processes.filter((p) => p.id === state.launchedPid || (state.targetDir && p.executablePath && underDir(p.executablePath, state.targetDir)));
  return snap.shortcuts.length === 0 && snap.registry.length === 0 && related.length === 0;
}

function dirRestored(state) {
  const dir = state.targetDir;
  if (!dir || !existsSync(dir)) return true;
  const pre = dirInfo(state.preflight, dir);
  return Boolean(pre?.exists) && readdirSync(dir).length === 0;
}

function parseUninstallCommand(text) {
  const parts = String(text || '').trim().match(/"[^"]*"|\S+/g) ?? [];
  const command = (parts.shift() ?? '').replace(/^"|"$/g, '');
  const args = parts.map((x) => x.replace(/^"|"$/g, ''));
  if (!args.some((x) => /^\/S$/i.test(x))) args.push('/S');
  return command ? { command, args } : null;
}

export function nsisUninstallSpec(targetDir, snap) {
  const exe = path.join(targetDir, 'uninstall.exe');
  if (existsSync(exe)) return { command: exe, args: ['/S'], okCodes: [0], label: 'NSIS 静默卸载（uninstall.exe /S）' };
  const reg = snap?.registry?.find((r) => r.uninstallString);
  const parsed = reg ? parseUninstallCommand(reg.uninstallString) : null;
  return parsed ? { ...parsed, okCodes: [0], label: 'NSIS 静默卸载（注册表 UninstallString + /S）' } : null;
}

export async function cleanupPhase(ctx, phase, opts, state) {
  const startedAt = new Date().toISOString(); const t0 = Date.now();
  const cleanup = { status: 'skipped', kept: false, actions: [], realConfigDir: { path: REAL_CONFIG_DIR, existedBefore: state.preflightConfigExisted, existsAfter: existsSync(REAL_CONFIG_DIR), deletedByCleanup: false } };
  if (opts.keepInstalled) { cleanup.reason = 'keep-installed'; cleanup.kept = true; cleanup.realConfigDir.existsAfter = existsSync(REAL_CONFIG_DIR); return cleanup; }
  let installedByUs = state.installedByUs;
  let snap = state.latestSnap ?? null;
  if (!installedByUs) {
    snap = await snapshot(ctx, phase, phase + ' 清理前探测是否已安装', { hashExes: false, record: true });
    installedByUs = hasInstallArtifacts(snap, state.preflight);
  }
  if (!installedByUs) { cleanup.reason = 'nothing-installed'; cleanup.realConfigDir.existsAfter = existsSync(REAL_CONFIG_DIR); return cleanup; }
  cleanup.installedByUs = true;
  if (!state.targetDir && phase === 'msi') {
    const reg = snap.registry.find((r) => r.installLocation);
    const regDir = reg?.installLocation ? path.resolve(String(reg.installLocation).replace(/^"|"$/g, '').replace(/[\\/]+$/, '')) : null;
    state.targetDir = snap.installDirs.find((d) => dirExes(snap, d.path).length > 0)?.path ?? (regDir && existsSync(regDir) ? regDir : null);
  }
  let uninstall = state.uninstall ?? null;
  if (!uninstall && phase === 'nsis' && state.targetDir) uninstall = nsisUninstallSpec(state.targetDir, snap);
  if (!uninstall && phase === 'msi') uninstall = { command: MSIEXEC, args: ['/x', opts.msi, '/qn', '/norestart'], okCodes: [0, 3010, 1605], label: 'MSI 静默卸载（/x <msi> /qn /norestart）' };
  let uninstallStep = null;
  if (uninstall) {
    cleanup.uninstallCommand = [uninstall.command, ...uninstall.args].map((x) => (/\s/.test(String(x)) ? '"' + x + '"' : String(x))).join(' ');
    uninstallStep = execStep(ctx, phase, uninstall.label, uninstall.command, uninstall.args, opts.timeoutMs, uninstall.okCodes ?? [0]);
    cleanup.uninstallExitCode = uninstallStep.exitCode; cleanup.uninstallStatus = uninstallStep.status;
  } else { cleanup.uninstallStatus = 'missing'; cleanup.actions.push('未找到卸载命令，尝试按本次安装残留清理'); }
  await waitUntil(ctx, phase, phase + ' 卸载后等待清理', 60000, (s) => phaseIsClean(s, state));
  snap = await snapshot(ctx, phase, phase + ' 卸载后状态快照', { hashExes: false, record: true });
  for (const s of snap.shortcuts) {
    if (existsSync(s.path)) { rmSync(s.path, { force: true }); cleanup.actions.push('删除残留开始菜单快捷方式：' + s.path); }
    const parent = path.dirname(s.path);
    if (path.basename(parent).toLowerCase() === PRODUCT_NAME.toLowerCase() && SHORTCUT_DIRS.some((d) => underDir(parent, d))) {
      try { if (existsSync(parent) && readdirSync(parent).length === 0) { rmdirSync(parent); cleanup.actions.push('删除空的开始菜单文件夹：' + parent); } } catch { /* 空目录删除失败仅记录，不掩盖最终残留核对 */ }
    }
  }
  for (const p of snap.processes) {
    if (p.id === state.launchedPid || (state.targetDir && p.executablePath && underDir(p.executablePath, state.targetDir))) {
      const kill = execStep(ctx, phase, '清理残留进程 pid=' + p.id, 'taskkill.exe', ['/PID', String(p.id), '/T', '/F'], 30000, [0, 128]);
      cleanup.actions.push('清理残留进程 pid=' + p.id + ' exit=' + kill.exitCode);
    }
  }
  if (state.targetDir && existsSync(state.targetDir)) {
    const pre = dirInfo(state.preflight, state.targetDir);
    if (pre?.exists) {
      for (const name of readdirSync(state.targetDir)) { rmSync(path.join(state.targetDir, name), { recursive: true, force: true }); cleanup.actions.push('清空安装前已存在目录中的残留：' + path.join(state.targetDir, name)); }
      if (readdirSync(state.targetDir).length === 0) cleanup.actions.push('保留安装前已存在的空目录：' + state.targetDir);
    } else { rmSync(state.targetDir, { recursive: true, force: true }); cleanup.actions.push('删除残留安装目录：' + state.targetDir); }
  }
  const finalSnap = await snapshot(ctx, phase, phase + ' 清理后最终状态快照', { hashExes: false, record: true });
  const relatedProcesses = finalSnap.processes.filter((p) => p.id === state.launchedPid || (state.targetDir && p.executablePath && underDir(p.executablePath, state.targetDir)));
  const residual = { targetDir: state.targetDir, targetDirExists: Boolean(state.targetDir && existsSync(state.targetDir)), targetDirEntries: state.targetDir && existsSync(state.targetDir) ? readdirSync(state.targetDir) : [], exesInTargetDir: state.targetDir ? dirExes(finalSnap, state.targetDir).map((e) => e.path) : [], shortcuts: finalSnap.shortcuts, registry: finalSnap.registry, processes: relatedProcesses, otherProcesses: finalSnap.processes.filter((p) => !relatedProcesses.includes(p)) };
  const clean = phaseIsClean(finalSnap, state) && dirRestored(state);
  const uninstallOk = !uninstall || uninstallStep?.status === 'pass';
  cleanup.status = clean && uninstallOk ? 'pass' : 'fail';
  cleanup.cleanAfterUninstall = clean; cleanup.uninstallOk = uninstallOk; cleanup.finalResidual = residual;
  cleanup.realConfigDir.existsAfter = existsSync(REAL_CONFIG_DIR);
  cleanup.durationMs = Date.now() - t0;
  ctx.steps.push({ phase, name: phase.toUpperCase() + ' 卸载与清理验证', command: cleanup.uninstallCommand ?? '手动清理残留', args: [], startedAt, durationMs: cleanup.durationMs, exitCode: cleanup.status === 'pass' ? 0 : 1, status: cleanup.status === 'pass' ? 'pass' : 'fail', detail: { actions: cleanup.actions, finalResidual: residual, uninstallExitCode: cleanup.uninstallExitCode ?? null, uninstallStatus: cleanup.uninstallStatus ?? null, realConfigDir: cleanup.realConfigDir } });
  return cleanup;
}
