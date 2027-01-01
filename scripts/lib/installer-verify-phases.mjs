// 11.2 安装验证阶段：NSIS（主验）与 MSI（可选）的安装、快捷方式/图标/卸载注册项核验、启动检查与清理。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { REAL_CONFIG_DIR, PRODUCT_NAME, LOCAL_APP_DATA, START_MENU_USER, MSIEXEC, BINARY_NAME, execStep, extractIcons, snapshot, waitUntil, dirExes, shortcutAt, shortcutReport, samePath, resolveIconSource, launchInstalledApp } from './installer-verify-runtime.mjs';
import { cleanupPhase, nsisUninstallSpec } from './installer-verify-cleanup.mjs';

export async function runNsisPhase(ctx, opts, inputs, staticRes, preflight, blocking) {
  const nsDir = path.join(LOCAL_APP_DATA, PRODUCT_NAME);
  const expectedLnk = path.join(START_MENU_USER, PRODUCT_NAME + '.lnk');
  const res = { status: 'skipped', reason: null, setupPath: inputs.setup.path, installDir: nsDir, expectedShortcutPath: expectedLnk, installedExe: null, installedExes: [], shortcut: null, discoveredShortcuts: [], uninstaller: null, registry: [], launch: null, cleanup: null, checks: {}, failedChecks: [], icons: {} };
  if (opts.skipInstall) { res.reason = 'skip-install'; return res; }
  if (blocking.length) { res.status = 'blocked'; res.reason = 'pre-existing-installation-detected'; res.blockingReasons = blocking; return res; }
  const state = { installedByUs: false, targetDir: nsDir, preflight, latestSnap: null, installedExePath: null, shortcutPaths: [], launchedPid: null, uninstall: null, preflightConfigExisted: existsSync(REAL_CONFIG_DIR) };
  res.status = 'fail';
  try {
    const install = execStep(ctx, 'nsis', 'NSIS 静默安装（/S）', inputs.setup.path, ['/S'], opts.timeoutMs, [0]);
    res.installExitCode = install.exitCode;
    await waitUntil(ctx, 'nsis', '等待 NSIS 安装完成（安装目录 exe/快捷方式/卸载注册项）', 60000, (snap) => dirExes(snap, nsDir).length > 0 && Boolean(shortcutAt(snap, expectedLnk)) && snap.registry.length > 0);
    const finalSnap = await snapshot(ctx, 'nsis', 'NSIS 安装后状态快照（exe sha256/快捷方式/卸载注册项）', { hashExes: true, record: true });
    state.installedByUs = dirExes(finalSnap, nsDir).length > 0 || Boolean(shortcutAt(finalSnap, expectedLnk)) || finalSnap.registry.length > 0;
    const exes = dirExes(finalSnap, nsDir).map((e) => ({ name: e.name, path: e.path, bytes: e.bytes, sha256: e.sha256 ?? null }));
    const installedExe = exes.find((e) => e.sha256 === inputs.productExe.sha256) ?? exes.find((e) => e.name.toLowerCase() !== 'uninstall.exe') ?? null;
    res.installedExes = exes; res.installedExe = installedExe;
    state.installedExePath = installedExe?.path ?? null;
    res.discoveredShortcuts = finalSnap.shortcuts;
    const shortcut = shortcutAt(finalSnap, expectedLnk) ?? finalSnap.shortcuts.find((s) => s.name.toLowerCase() === (PRODUCT_NAME + '.lnk').toLowerCase()) ?? null;
    state.shortcutPaths = finalSnap.shortcuts.map((s) => s.path);
    const uninstallerPath = installedExe ? path.join(path.dirname(installedExe.path), 'uninstall.exe') : path.join(nsDir, 'uninstall.exe');
    res.uninstaller = { path: uninstallerPath, exists: existsSync(uninstallerPath), sha256: exes.find((e) => samePath(e.path, uninstallerPath))?.sha256 ?? null };
    res.registry = finalSnap.registry;
    const iconItems = [];
    if (installedExe) iconItems.push({ id: 'nsis-installed-exe', path: installedExe.path });
    const shortcutIconSource = shortcut ? resolveIconSource(shortcut.iconLocation, shortcut.targetPath) : null;
    if (shortcutIconSource && existsSync(shortcutIconSource)) iconItems.push({ id: 'nsis-shortcut-icon', path: shortcutIconSource });
    if (res.uninstaller.exists) iconItems.push({ id: 'nsis-uninstaller', path: uninstallerPath });
    const nsisIcons = iconItems.length ? extractIcons(ctx, 'nsis', '提取安装后 exe/快捷方式/uninstaller 图标', iconItems) : {};
    res.icons = nsisIcons;
    res.shortcut = shortcutReport(shortcut, expectedLnk, nsisIcons['nsis-shortcut-icon'] ?? null);
    res.shortcutIconSource = shortcutIconSource;
    const productIconHash = staticRes.icons['product-exe']?.pixelSha256 ?? null;
    const uninstallerIconRequired = Boolean(staticRes.config.uninstallerIconConfigured);
    const checks = {
      installExitCodeOk: install.status === 'pass',
      installedExeSha256MatchesProduct: Boolean(installedExe && installedExe.sha256 === inputs.productExe.sha256),
      shortcutExists: Boolean(shortcut),
      shortcutAtExpectedPath: Boolean(shortcut && samePath(shortcut.path, expectedLnk)),
      shortcutTargetMatchesInstalledExe: Boolean(shortcut && installedExe && samePath(shortcut.targetPath, installedExe.path)),
      shortcutTargetExists: Boolean(res.shortcut.target?.exists),
      shortcutTargetSha256MatchesProduct: Boolean(res.shortcut.target?.sha256 && res.shortcut.target.sha256 === inputs.productExe.sha256),
      shortcutIconMatchesProduct: Boolean(nsisIcons['nsis-shortcut-icon']?.ok && nsisIcons['nsis-shortcut-icon'].pixelSha256 === productIconHash),
      installedExeIconMatchesProduct: Boolean(nsisIcons['nsis-installed-exe']?.ok && nsisIcons['nsis-installed-exe'].pixelSha256 === productIconHash),
      uninstallerExists: Boolean(res.uninstaller.exists),
      registryEntryFound: finalSnap.registry.length > 0,
    };
    if (uninstallerIconRequired) checks.uninstallerIconMatchesProduct = Boolean(nsisIcons['nsis-uninstaller']?.ok && nsisIcons['nsis-uninstaller'].pixelSha256 === productIconHash);
    res.checks = checks;
    state.uninstall = nsisUninstallSpec(nsDir, finalSnap);
    let launch = { status: 'skipped', reason: 'skip-launch' };
    if (!opts.skipLaunch) {
      if (!installedExe) launch = { status: 'skipped', reason: 'installed-exe-not-found' };
      else if (!checks.installedExeSha256MatchesProduct) launch = { status: 'skipped', reason: 'installed-exe-sha-mismatch' };
      else if (preflight.processes.length > 0) launch = { status: 'skipped', reason: 'other-related-process-running' };
      else { launch = await launchInstalledApp(ctx, installedExe.path); state.launchedPid = launch.processId ?? null; }
    }
    res.launch = launch;
    res.failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([key]) => key);
    if (launch.status === 'fail') res.failedChecks.push('launch');
    if (launch.status === 'skipped' && !['skip-launch', 'installed-exe-sha-mismatch', 'installed-exe-not-found', 'other-related-process-running'].includes(launch.reason)) res.failedChecks.push('launch');
    res.status = res.failedChecks.length === 0 ? 'pass' : 'fail';
  } catch (err) { res.error = err.message; res.status = 'fail'; }
  finally {
    try { res.cleanup = await cleanupPhase(ctx, 'nsis', opts, state); } catch (err) { res.cleanup = { status: 'fail', error: err.message }; }
    if (res.cleanup?.status === 'fail') res.status = 'fail';
  }
  return res;
}

export async function runMsiPhase(ctx, opts, inputs, staticRes, preflight, blocking) {
  const res = { status: 'skipped', reason: null, msiPath: inputs.msi?.path ?? null, installDir: null, installedExe: null, installedExes: [], shortcut: null, discoveredShortcuts: [], registry: [], cleanup: null, checks: {}, failedChecks: [], icons: {} };
  if (!inputs.msi) { res.reason = 'not-provided'; return res; }
  if (opts.skipInstall) { res.reason = 'skip-install'; return res; }
  if (blocking.length) { res.status = 'blocked'; res.reason = 'pre-existing-installation-detected'; res.blockingReasons = blocking; return res; }
  const state = { installedByUs: false, targetDir: null, preflight, latestSnap: null, installedExePath: null, shortcutPaths: [], launchedPid: null, uninstall: null, preflightConfigExisted: existsSync(REAL_CONFIG_DIR) };
  res.status = 'fail';
  try {
    const install = execStep(ctx, 'msi', 'MSI 静默安装（/i <msi> /qn /norestart）', MSIEXEC, ['/i', inputs.msi.path, '/qn', '/norestart'], opts.timeoutMs, [0, 3010]);
    res.installExitCode = install.exitCode;
    const blockedByPolicy = [1602, 1625].includes(install.exitCode) || /EACCES|EPERM|access denied/i.test(install.detail.error ?? '');
    if (blockedByPolicy) { res.status = 'blocked'; res.reason = 'msiexec 被权限/策略阻止（exit=' + install.exitCode + '）'; res.blockedByPolicy = true; }
    else {
      await waitUntil(ctx, 'msi', '等待 MSI 安装完成（安装目录 exe/快捷方式/卸载注册项）', 60000, (snap) => snap.registry.length > 0 && snap.installDirs.some((d) => dirExes(snap, d.path).length > 0) && snap.shortcuts.length > 0);
      const finalSnap = await snapshot(ctx, 'msi', 'MSI 安装后状态快照（exe sha256/快捷方式/卸载注册项）', { hashExes: true, record: true });
      state.installedByUs = finalSnap.registry.length > 0 || finalSnap.shortcuts.length > 0 || finalSnap.installDirs.some((d) => dirExes(finalSnap, d.path).length > 0);
      const allExes = finalSnap.installDirs.flatMap((d) => dirExes(finalSnap, d.path).map((e) => ({ name: e.name, path: e.path, dir: d.path, bytes: e.bytes, sha256: e.sha256 ?? null })));
      const installedExe = allExes.find((e) => e.sha256 === inputs.productExe.sha256) ?? allExes.find((e) => e.name.toLowerCase() === BINARY_NAME.toLowerCase()) ?? allExes[0] ?? null;
      res.installedExes = allExes; res.installedExe = installedExe;
      state.installedExePath = installedExe?.path ?? null;
      const reg = finalSnap.registry.find((r) => r.windowsInstaller === 1 || r.windowsInstaller === '1') ?? finalSnap.registry[0] ?? null;
      const regDir = reg?.installLocation ? path.resolve(String(reg.installLocation).replace(/^"|"$/g, '').replace(/[\\/]+$/, '')) : null;
      const targetDir = installedExe ? path.dirname(installedExe.path) : regDir && existsSync(regDir) ? regDir : null;
      state.targetDir = targetDir;
      res.installDir = targetDir; res.registry = finalSnap.registry; res.discoveredShortcuts = finalSnap.shortcuts;
      state.shortcutPaths = finalSnap.shortcuts.map((s) => s.path);
      const mainName = (PRODUCT_NAME + '.lnk').toLowerCase();
      const shortcut = finalSnap.shortcuts.find((s) => s.name.toLowerCase() === mainName && installedExe && samePath(s.targetPath, installedExe.path)) ?? finalSnap.shortcuts.find((s) => s.name.toLowerCase() === mainName) ?? finalSnap.shortcuts.find((s) => installedExe && samePath(s.targetPath, installedExe.path)) ?? null;
      const iconItems = [];
      if (installedExe) iconItems.push({ id: 'msi-installed-exe', path: installedExe.path });
      const shortcutIconSource = shortcut ? resolveIconSource(shortcut.iconLocation, shortcut.targetPath) : null;
      if (shortcutIconSource && existsSync(shortcutIconSource)) iconItems.push({ id: 'msi-shortcut-icon', path: shortcutIconSource });
      const msiIcons = iconItems.length ? extractIcons(ctx, 'msi', '提取 MSI 安装后 exe/快捷方式图标', iconItems) : {};
      res.icons = msiIcons;
      res.shortcut = shortcutReport(shortcut, null, msiIcons['msi-shortcut-icon'] ?? null);
      res.shortcutIconSource = shortcutIconSource;
      const productIconHash = staticRes.icons['product-exe']?.pixelSha256 ?? null;
      const checks = {
        installExitCodeOk: install.status === 'pass',
        installedExeFound: Boolean(installedExe),
        installedExeSha256MatchesProduct: Boolean(installedExe && installedExe.sha256 === inputs.productExe.sha256),
        shortcutFound: Boolean(shortcut),
        shortcutTargetMatchesInstalledExe: Boolean(shortcut && installedExe && samePath(shortcut.targetPath, installedExe.path)),
        shortcutTargetExists: Boolean(res.shortcut.target?.exists),
        shortcutTargetSha256MatchesProduct: Boolean(res.shortcut.target?.sha256 && res.shortcut.target.sha256 === inputs.productExe.sha256),
        shortcutIconMatchesProduct: Boolean(msiIcons['msi-shortcut-icon']?.ok && msiIcons['msi-shortcut-icon'].pixelSha256 === productIconHash),
        installedExeIconMatchesProduct: Boolean(msiIcons['msi-installed-exe']?.ok && msiIcons['msi-installed-exe'].pixelSha256 === productIconHash),
        registryEntryFound: finalSnap.registry.length > 0,
      };
      res.checks = checks;
      res.failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([key]) => key);
      res.status = res.failedChecks.length === 0 ? 'pass' : 'fail';
      if (targetDir) state.uninstall = { command: MSIEXEC, args: ['/x', inputs.msi.path, '/qn', '/norestart'], okCodes: [0, 3010, 1605], label: 'MSI 静默卸载（/x <msi> /qn /norestart）' };
    }
  } catch (err) { res.error = err.message; if (res.status !== 'blocked') res.status = 'fail'; }
  finally {
    try { res.cleanup = await cleanupPhase(ctx, 'msi', opts, state); } catch (err) { res.cleanup = { status: 'fail', error: err.message }; }
    if (res.cleanup?.status === 'fail' && res.status !== 'blocked') res.status = 'fail';
  }
  return res;
}
