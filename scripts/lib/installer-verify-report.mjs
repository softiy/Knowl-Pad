// 11.2 验收摘要：把静态、NSIS、MSI 的检查结果归并为 acceptance11_2 与逐项 checks；不修改系统。
import { clip } from './installer-verify-runtime.mjs';

function summaryChecks(staticRes, nsis, msi) {
  return {
    static: staticRes.checks,
    nsis: {
      installExitCode: nsis.installExitCode ?? null,
      installedExeMatchesExpectedBundlePayload: nsis.checks?.installedExeMatchesExpectedBundlePayload ?? null,
      installedExeDiffersFromProductOnlyByBundleType: nsis.checks?.installedExeDiffersFromProductOnlyByBundleType ?? null,
      shortcutExists: nsis.checks?.shortcutExists ?? null,
      shortcutAtExpectedPath: nsis.checks?.shortcutAtExpectedPath ?? null,
      shortcutTargetMatchesInstalledExe: nsis.checks?.shortcutTargetMatchesInstalledExe ?? null,
      shortcutTargetMatchesExpectedBundlePayload: nsis.checks?.shortcutTargetMatchesExpectedBundlePayload ?? null,
      shortcutTargetDiffersFromProductOnlyByBundleType: nsis.checks?.shortcutTargetDiffersFromProductOnlyByBundleType ?? null,
      shortcutIconMatchesProduct: nsis.checks?.shortcutIconMatchesProduct ?? null,
      installedExeIconMatchesProduct: nsis.checks?.installedExeIconMatchesProduct ?? null,
      uninstallerExists: nsis.checks?.uninstallerExists ?? null,
      uninstallerIconMatchesProduct: nsis.checks?.uninstallerIconMatchesProduct ?? null,
      registryEntryFound: nsis.checks?.registryEntryFound ?? null,
      launch: nsis.launch?.status ?? 'skipped',
      cleanup: nsis.cleanup?.status ?? 'skipped',
    },
    msi: msi.status === 'skipped' || msi.status === 'blocked' ? null : {
      installExitCode: msi.installExitCode ?? null,
      installedExeMatchesExpectedBundlePayload: msi.checks?.installedExeMatchesExpectedBundlePayload ?? null,
      installedExeDiffersFromProductOnlyByBundleType: msi.checks?.installedExeDiffersFromProductOnlyByBundleType ?? null,
      shortcutFound: msi.checks?.shortcutFound ?? null,
      shortcutTargetMatchesInstalledExe: msi.checks?.shortcutTargetMatchesInstalledExe ?? null,
      shortcutTargetMatchesExpectedBundlePayload: msi.checks?.shortcutTargetMatchesExpectedBundlePayload ?? null,
      shortcutTargetDiffersFromProductOnlyByBundleType: msi.checks?.shortcutTargetDiffersFromProductOnlyByBundleType ?? null,
      shortcutIconMatchesProduct: msi.checks?.shortcutIconMatchesProduct ?? null,
      installedExeIconMatchesProduct: msi.checks?.installedExeIconMatchesProduct ?? null,
      registryEntryFound: msi.checks?.registryEntryFound ?? null,
      cleanup: msi.cleanup?.status ?? 'skipped',
    },
  };
}

function summaryNotes(opts, staticRes, preflight, nsis, msi) {
  const notes = [];
  if (staticRes.msiIcon?.equalsKnownWindowsInstallerDefault) notes.push(staticRes.msiIcon.note);
  if (staticRes.bundleType?.eligible) notes.push('Tauri v2.11.5 bundle-type 判据：产品 exe 唯一标记 ' + staticRes.bundleType.marker + ' 位于字节偏移 ' + staticRes.bundleType.markerOffset + '（3 字节标记 patchOffset ' + staticRes.bundleType.patchOffset + '）；NSIS 期望 ' + staticRes.bundleType.expected.nsis.expectedMarker + '（sha256 ' + staticRes.bundleType.expected.nsis.expectedSha256 + '），MSI 期望 ' + staticRes.bundleType.expected.msi.expectedMarker + '（sha256 ' + staticRes.bundleType.expected.msi.expectedSha256 + '）；安装版/快捷方式目标须精确匹配对应期望载荷且与产品 exe 仅差该 3 字节，不忽略差异、不降为只比大小。');
  else notes.push('产品 exe 未找到唯一 __TAURI_BUNDLE_TYPE_VAR_UNK__ 标记，无法构造 bundle-type 期望载荷，按 fail 处理：' + (staticRes.bundleType?.reason ?? '缺少 bundleType 信息'));
  if (staticRes.config.uninstallerIconConfigured) notes.push('tauri.conf 同时配置了 uninstallerIcon（与 installerIcon 同值 icons/icon.ico）：让卸载器/卸载入口保持产品图标一致；D3 只硬性要求 installerIcon，脚本在配置了 uninstallerIcon 时一并核验 uninstall.exe 图标。');
  if (opts.keepInstalled) notes.push('--keep-installed：保留安装与快捷方式，未做卸载/清理验收；重复运行前需先手动卸载或使用新环境。');
  if (nsis.launch?.status === 'skipped') notes.push('NSIS 启动/窗口检查未执行或未完成：' + nsis.launch.reason + '；该子项记 skipped，不冒充通过。');
  if (msi.status === 'skipped') notes.push('MSI 未验证：' + msi.reason + '；MSI 子项记 skipped，不冒充通过。');
  if (preflight?.otherRelatedProcesses?.length) notes.push('安装前存在非安装目录的相关进程（如测试构建），不阻断安装/清理，启动检查按跳过处理以免并发干扰：' + preflight.otherRelatedProcesses.map((p) => 'pid=' + p.id + ' ' + (p.executablePath || p.name)).join('；'));
  if (preflight?.existingInstallReasons?.length && !opts.skipInstall) notes.push('安装前检测到已有安装/快捷方式/注册项/进程，已阻断安装验证以免误删用户安装。');
  return notes;
}

export function buildSummary(opts, staticRes, preflight, nsis, msi, inputs) {
  const failed = []; const blocked = []; const skipped = [];
  for (const key of staticRes.failedChecks ?? []) failed.push('static.' + key);
  if (nsis.status === 'fail') {
    for (const key of nsis.failedChecks ?? []) failed.push('nsis.' + key);
    if (nsis.cleanup?.status === 'fail') failed.push('nsis.cleanup');
    if (nsis.error) failed.push('nsis.error: ' + clip(nsis.error, 300));
  }
  if (msi.status === 'fail') {
    for (const key of msi.failedChecks ?? []) failed.push('msi.' + key);
    if (msi.cleanup?.status === 'fail') failed.push('msi.cleanup');
    if (msi.error) failed.push('msi.error: ' + clip(msi.error, 300));
  }
  if (nsis.status === 'blocked') blocked.push('nsis: ' + nsis.reason + (nsis.blockingReasons?.length ? '（' + nsis.blockingReasons.join('；') + '）' : ''));
  if (nsis.status === 'skipped') skipped.push('nsis: ' + (nsis.reason ?? 'skipped'));
  if (nsis.launch?.status === 'skipped') skipped.push('nsis.launch: ' + nsis.launch.reason);
  if (nsis.cleanup?.status === 'skipped') skipped.push('nsis.cleanup: ' + nsis.cleanup.reason);
  if (msi.status === 'skipped') skipped.push('msi: ' + (msi.reason ?? 'skipped'));
  if (msi.status === 'blocked') skipped.push('msi: blocked - ' + msi.reason);
  if (msi.cleanup?.status === 'skipped') skipped.push('msi.cleanup: ' + msi.cleanup.reason);
  const staticPass = Boolean(staticRes.pass);
  const installRequested = !opts.skipInstall;
  let acceptance = 'pass';
  if (!staticPass || (installRequested && nsis.status === 'fail') || msi.status === 'fail') acceptance = 'fail';
  else if (nsis.status === 'blocked') acceptance = 'blocked';
  else if (opts.skipInstall || opts.keepInstalled) acceptance = 'incomplete';
  else if (nsis.status !== 'pass') acceptance = 'fail';
  else if (nsis.launch?.status !== 'pass') acceptance = 'incomplete';
  else if (!opts.msi || msi.status === 'skipped' || msi.status === 'blocked') acceptance = 'incomplete';
  const exitCode = failed.length > 0 || nsis.status === 'blocked' ? 1 : 0;
  const ns = nsis.shortcut?.found ? nsis.shortcut : null;
  const ms = msi.shortcut?.found ? msi.shortcut : null;
  const checks = summaryChecks(staticRes, nsis, msi);
  const notes = summaryNotes(opts, staticRes, preflight, nsis, msi);
  return {
    scope: opts.skipInstall ? 'static-only' : 'full', pass: acceptance === 'pass', acceptance11_2: acceptance, exitCode,
    setupIconIsProductIcon: Boolean(staticRes.checks?.setupIconIsProductIcon), productExeSha256: inputs.productExe.sha256 ?? null, productBundleType: staticRes.bundleType ?? null,
    shortcutPath: ns?.path ?? null, shortcutTarget: ns?.targetPath ?? null, shortcutTargetSha256: ns?.target?.sha256 ?? null, shortcutTargetExpectedBundleSha256: nsis.shortcut?.targetExpectedBundleSha256 ?? null, shortcutTargetBundleTypePatch: nsis.shortcut?.bundleTypePatch ?? null,
    installedExeRawSha256: nsis.installedExeRawSha256 ?? null, installedExeExpectedBundleSha256: nsis.installedExeExpectedBundleSha256 ?? null, bundleTypePatch: nsis.bundleTypePatch ?? null,
    msiShortcutPath: ms?.path ?? null, msiShortcutTarget: ms?.targetPath ?? null, msiShortcutTargetRawSha256: ms?.target?.sha256 ?? null, msiShortcutTargetExpectedBundleSha256: msi.shortcut?.targetExpectedBundleSha256 ?? null, msiShortcutTargetBundleTypePatch: msi.shortcut?.bundleTypePatch ?? null,
    msiInstalledExeRawSha256: msi.installedExeRawSha256 ?? null, msiInstalledExeExpectedBundleSha256: msi.installedExeExpectedBundleSha256 ?? null, msiBundleTypePatch: msi.bundleTypePatch ?? null,
    checks, failed, blocked, skipped, notes,
  };
}
