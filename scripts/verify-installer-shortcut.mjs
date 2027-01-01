#!/usr/bin/env node
// 11.2 安装包与开始菜单快捷方式验收（D3/PRD D-83、DEBT-64）：NSIS 主验，MSI 可选。
// 静态：setup.exe / MSI / 产品 exe / icons/icon.ico 的 sha256、32x32 图标（PS 5.1 ExtractAssociatedIcon）；
// 动态：NSIS `/S` 安装 → 安装版 exe 载荷（产品 exe + Tauri bundle-type 标记 NSS 的期望 sha256/全字节比对）、
//       开始菜单快捷方式（存在/目标/sha256/图标）、uninstaller、卸载注册项、启动窗口 → 卸载并核对无残留；
//       MSI `/i ... /qn /norestart` → 安装版 exe 载荷（MSI 标记）、安装目录/快捷方式/卸载注册项 → `/x` 清理。
// 判据：产品 exe 必须恰好含 1 个 __TAURI_BUNDLE_TYPE_VAR_UNK__；NSIS/MSI 安装版与快捷方式目标必须分别精确等于
//       把该唯一 UNK 标记替换为 NSS/MSI 后的期望载荷，且与产品 exe 仅差该 3 字节（不忽略差异、不降到只比大小）。
// 只读系统状态；安装/卸载只针对本次运行创建的对象，绝不删除真实 %APPDATA%\com.knowlpad.desktop。
// 结构：本文件=CLI/静态检查/摘要/证据；scripts/lib/installer-verify-runtime.mjs=PS 调用/快照/启动/清理；
//       scripts/lib/installer-verify-phases.mjs=NSIS/MSI 阶段；scripts/lib/installer-verify-windows.ps1=PS 5.1 探测。
//       scripts/lib/installer-verify-bundle-type.mjs=bundle-type 期望载荷纯函数与自测（--self-test）。
// 退出码：0=本次范围内无失败（是否完整通过看 summary.acceptance11_2）；1=有检查失败或 NSIS 阶段被阻断；2=参数错误。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ROOT, LOCAL_APP_DATA, PROGRAM_FILES, PROGRAM_DATA, REAL_CONFIG_DIR, PS51_EXE, KNOWN_NSIS_DEFAULT_PIXEL_SHA256, KNOWN_MSI_DEFAULT_PIXEL_SHA256, asArray, clip, samePath, createContext, extractIcons, fileInfo, snapshot, existingInstallReasons, isInstalledLocationProcess } from './lib/installer-verify-runtime.mjs';
import { runNsisPhase, runMsiPhase } from './lib/installer-verify-phases.mjs';
import { buildSummary } from './lib/installer-verify-report.mjs';
import { inspectProductBundleType } from './lib/installer-verify-bundle-type.mjs';

const DEFAULT_JSON = path.join(ROOT, 'target', 'verify-installer-shortcut', 'result.json');
const DEFAULT_ICON_ICO = path.join(ROOT, 'src-tauri', 'icons', 'icon.ico');
const DEFAULT_CONFIG = path.join(ROOT, 'src-tauri', 'tauri.conf.json');

function usage() {
  return [
    '用法: node scripts/verify-installer-shortcut.mjs --setup <NSIS setup.exe> --product-exe <release exe> [选项]',
    '',
    '必填:',
    '  --setup <path>       NSIS 安装包（11.2 主验收对象）',
    '  --product-exe <path> 同提交 release 产品 exe（用于 sha256 与图标对比）',
    '可选:',
    '  --msi <path>         同时验证 MSI（静默安装/快捷方式/卸载注册项/清理）；未提供时 acceptance11_2=incomplete',
    '  --json <out.json>    证据 JSON 输出路径（默认 target/verify-installer-shortcut/result.json）',
    '  --icon-ico <path>    产品图标参照（默认 src-tauri/icons/icon.ico）',
    '  --config <path>      tauri.conf.json（默认 src-tauri/tauri.conf.json）',
    '  --timeout-ms <ms>    单次安装/卸载命令等待上限（默认 300000）',
    '  --keep-installed     保留安装与快捷方式，不做卸载验收（acceptance11_2=incomplete）',
    '  --skip-install       仅做安装包静态检查，不安装（acceptance11_2=incomplete）',
    '  --skip-launch        跳过 NSIS 安装后的启动/窗口检查（launch 记 skipped；acceptance11_2=incomplete，不冒充通过）',
    '  --help, -h           显示本帮助',
    '',
    '退出码: 0=本次范围内无失败（看 summary.acceptance11_2）；1=有检查失败或 NSIS 阶段被阻断；2=参数/用法错误。',
    '说明: 只读系统状态；安装/卸载只针对本次运行创建的对象；不删除 %APPDATA%\\com.knowlpad.desktop。',
    '判据: 产品 exe 恰好 1 个 __TAURI_BUNDLE_TYPE_VAR_UNK__；NSIS/MSI 安装版与快捷方式目标须精确等于替换为 NSS/MSI 的期望载荷（仅差该 3 字节）。',
    '      acceptance11_2=pass 要求静态、NSIS、MSI、清理与启动检查全部通过；bundle-type 自测: node scripts/lib/installer-verify-bundle-type.mjs --self-test',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { setup: null, msi: null, productExe: null, json: DEFAULT_JSON, iconIco: DEFAULT_ICON_ICO, config: DEFAULT_CONFIG, timeoutMs: 300000, keepInstalled: false, skipInstall: false, skipLaunch: false, help: false };
  const flags = { '--setup': 'setup', '--msi': 'msi', '--product-exe': 'productExe', '--json': 'json', '--icon-ico': 'iconIco', '--config': 'config', '--timeout-ms': 'timeoutMs' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--keep-installed') opts.keepInstalled = true;
    else if (arg === '--skip-install') opts.skipInstall = true;
    else if (arg === '--skip-launch') opts.skipLaunch = true;
    else if (arg in flags) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('参数 ' + arg + ' 缺少取值');
      opts[flags[arg]] = value; i += 1;
    } else throw new Error('未知参数：' + arg);
  }
  if (opts.help) return opts;
  if (!opts.setup) throw new Error('缺少必填参数 --setup <NSIS setup.exe>');
  if (!opts.productExe) throw new Error('缺少必填参数 --product-exe <release exe>');
  opts.timeoutMs = Number(opts.timeoutMs);
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 10000) throw new Error('--timeout-ms 必须为 >= 10000 的数字');
  for (const key of ['setup', 'msi', 'productExe', 'json', 'iconIco', 'config']) if (opts[key]) opts[key] = path.resolve(opts[key]);
  return opts;
}

function readNsisConfig(configPath) {
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    const nsis = cfg?.bundle?.windows?.nsis ?? {};
    return { path: configPath, readable: true, installerIcon: nsis.installerIcon ?? null, uninstallerIcon: nsis.uninstallerIcon ?? null, rawInstallMode: nsis.installMode ?? null, installMode: nsis.installMode ?? 'currentUser (default)', startMenuFolder: nsis.startMenuFolder ?? null };
  } catch (err) { return { path: configPath, readable: false, error: err.message }; }
}

function staticVerdict(cfg, icons, inputs, bundleType) {
  const px = (x) => (x?.ok ? x.pixelSha256 : null);
  const setupHash = px(icons.setup); const productHash = px(icons['product-exe']); const icoHash = px(icons['icon-ico']); const msiHash = px(icons.msi);
  const setupIconMatchesProductExe = Boolean(setupHash && productHash && setupHash === productHash);
  const setupIconMatchesIconIco = Boolean(setupHash && icoHash && setupHash === icoHash);
  const productExeIconMatchesIconIco = Boolean(productHash && icoHash && productHash === icoHash);
  const setupIconEqualsKnownNsisDefault = Boolean(setupHash && setupHash === KNOWN_NSIS_DEFAULT_PIXEL_SHA256);
  const msiIconMatchesProduct = Boolean(msiHash && productHash && msiHash === productHash);
  const msiIconEqualsKnownWindowsInstallerDefault = Boolean(msiHash && msiHash === KNOWN_MSI_DEFAULT_PIXEL_SHA256);
  const iconIco = inputs.iconIco.path;
  const resolvedInstallerIcon = cfg.readable && cfg.installerIcon ? path.resolve(path.dirname(cfg.path), cfg.installerIcon) : null;
  const resolvedUninstallerIcon = cfg.readable && cfg.uninstallerIcon ? path.resolve(path.dirname(cfg.path), cfg.uninstallerIcon) : null;
  const installerIconConfigured = Boolean(cfg.readable && cfg.installerIcon && samePath(resolvedInstallerIcon, iconIco));
  const installModeNotPerMachine = Boolean(cfg.readable && (cfg.rawInstallMode == null || cfg.rawInstallMode === 'currentUser'));
  const uninstallerIconConfigured = Boolean(cfg.readable && cfg.uninstallerIcon);
  const uninstallerIconConfigOk = !uninstallerIconConfigured || samePath(resolvedUninstallerIcon, iconIco);
  const setupIconIsProductIcon = Boolean(setupIconMatchesProductExe && setupIconMatchesIconIco && productExeIconMatchesIconIco && !setupIconEqualsKnownNsisDefault);
  const checks = { configReadable: cfg.readable, installerIconConfigured, installModeNotPerMachine, uninstallerIconConfigOk, productExeHasSingleTauriBundleTypeMarker: bundleType.eligible === true, setupIconMatchesProductExe, setupIconMatchesIconIco, productExeIconMatchesIconIco, setupIconDiffersFromKnownNsisDefault: Boolean(setupHash && !setupIconEqualsKnownNsisDefault), setupIconIsProductIcon };
  const config = { ...cfg, resolvedInstallerIcon, resolvedUninstallerIcon, installerIconConfigured, installModeNotPerMachine, uninstallerIconConfigured, uninstallerIconConfigOk };
  const msiIcon = { ...(icons.msi ?? { ok: false, error: '未提供 --msi 或未提取' }), matchesProductExe: msiIconMatchesProduct, equalsKnownWindowsInstallerDefault: msiIconEqualsKnownWindowsInstallerDefault, note: !inputs.msi ? '未提供 --msi' : msiIconEqualsKnownWindowsInstallerDefault ? 'Windows Installer 默认文件图标：Tauri WiX 不提供 MSI 文件图标配置；11.2 的 installerIcon 要求针对 NSIS，MSI 快捷方式图标另行核验。' : msiIconMatchesProduct ? 'MSI 文件图标与产品图标一致' : 'MSI 文件图标与产品图标及已知的 Windows Installer 默认图标均不一致，请人工复核。' };
  const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([key]) => key);
  return { pass: failedChecks.length === 0, checks, failedChecks, config, msiIcon, icons, bundleType };
}

function runStatic(ctx, inputs) {
  const iconItems = [{ id: 'setup', path: inputs.setup.path }, { id: 'product-exe', path: inputs.productExe.path }, { id: 'icon-ico', path: inputs.iconIco.path }];
  if (inputs.msi?.exists) iconItems.push({ id: 'msi', path: inputs.msi.path });
  const icons = extractIcons(ctx, 'static', '提取 setup/MSI/产品 exe/icon.ico 图标（Windows PowerShell 5.1 ExtractAssociatedIcon）', iconItems);
  const bundleType = inspectProductBundleType(readFileSync(inputs.productExe.path));
  return staticVerdict(readNsisConfig(ctx.opts.config), icons, inputs, bundleType);
}

function finishReport(ctx, report, summary) {
  report.steps = ctx.steps; report.summary = summary; report.outputPath = ctx.opts.json;
  mkdirSync(path.dirname(ctx.opts.json), { recursive: true });
  writeFileSync(ctx.opts.json, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return report;
}

function printSummary(report) {
  const s = report.summary ?? {}; const n = report.install?.nsis; const m = report.install?.msi;
  const legacy = report.static?.checks?.setupIconDiffersFromKnownNsisDefault === undefined ? '(未提取)' : report.static.checks.setupIconDiffersFromKnownNsisDefault ? '否' : '是';
  console.log('\n===== 11.2 安装包 / 开始菜单快捷方式验收摘要 =====');
  console.log('scope=' + s.scope + ' | acceptance11_2=' + s.acceptance11_2 + ' | pass=' + s.pass + ' | exit=' + s.exitCode);
  console.log('产品 exe sha256: ' + (s.productExeSha256 ?? '(无)') + ' | bundle-type 标记: ' + (s.productBundleType?.eligible ? (s.productBundleType.marker + ' @ ' + s.productBundleType.markerOffset + ' ×' + s.productBundleType.markerOccurrences) : '不可判定'));
  console.log('setup 图标=产品图标: ' + s.setupIconIsProductIcon + ' | 等于旧 NSIS 默认图标: ' + legacy);
  console.log('NSIS: ' + (n?.status ?? 'skipped') + (n?.reason ? '(' + n.reason + ')' : '') + ' | 载荷=期望: ' + (s.checks?.nsis?.installedExeMatchesExpectedBundlePayload ?? 'n/a') + ' | 仅差3字节: ' + (s.checks?.nsis?.installedExeDiffersFromProductOnlyByBundleType ?? 'n/a') + ' | 启动: ' + (s.checks?.nsis?.launch ?? 'skipped') + ' | 卸载清理: ' + (n?.cleanup?.status ?? 'skipped'));
  console.log('NSIS 快捷方式: ' + (s.shortcutPath ?? '(无)') + ' -> ' + (s.shortcutTarget ?? '(无)'));
  console.log('NSIS 安装版 raw/期望 sha256: ' + (s.installedExeRawSha256 ?? '(无)') + ' / ' + (s.installedExeExpectedBundleSha256 ?? '(无)'));
  console.log('快捷方式目标 raw/期望 sha256: ' + (s.shortcutTargetSha256 ?? '(无)') + ' / ' + (s.shortcutTargetExpectedBundleSha256 ?? '(无)'));
  if (s.bundleTypePatch) console.log('bundleTypePatch(NSIS): ' + s.bundleTypePatch.marker + ' -> ' + s.bundleTypePatch.expectedMarker + ' | patchOffset=' + s.bundleTypePatch.offset + ' | diffOffsets=' + JSON.stringify(s.bundleTypePatch.differingByteOffsets) + ' | onlyMarkerBytesDiffer=' + s.bundleTypePatch.onlyMarkerBytesDiffer);
  console.log('MSI: ' + (m?.status ?? 'skipped') + (m?.reason ? '(' + m.reason + ')' : '') + ' | 载荷=期望: ' + (s.checks?.msi?.installedExeMatchesExpectedBundlePayload ?? 'n/a') + ' | 仅差3字节: ' + (s.checks?.msi?.installedExeDiffersFromProductOnlyByBundleType ?? 'n/a') + ' | 快捷方式: ' + (m?.shortcut?.path ?? '(无)') + ' | 卸载清理: ' + (m?.cleanup?.status ?? 'skipped'));
  console.log('MSI 安装版 raw/期望 sha256: ' + (s.msiInstalledExeRawSha256 ?? '(无)') + ' / ' + (s.msiInstalledExeExpectedBundleSha256 ?? '(无)'));
  if (s.failed?.length) console.error('❌ 失败项: ' + s.failed.join('; '));
  if (s.blocked?.length) console.error('⛔ 阻断项: ' + s.blocked.join('; '));
  if (s.skipped?.length) console.log('ℹ️ 跳过/未验证: ' + s.skipped.join('; '));
  for (const note of s.notes ?? []) console.log('ℹ️ ' + note);
  console.log('证据 JSON: ' + report.outputPath);
  console.log('结论: ' + (s.acceptance11_2 === 'pass' ? '✅ 11.2 通过（本次范围内）' : s.acceptance11_2 === 'incomplete' ? 'ℹ️ 未完成全量 11.2 验收（acceptance11_2=incomplete）' : s.acceptance11_2 === 'blocked' ? '⛔ 11.2 被阻断（见 blocked）' : '❌ 11.2 未通过'));
}

async function runVerify(opts) {
  const ctx = createContext(opts);
  const generatedAt = new Date().toISOString();
  const preflightConfigExisted = existsSync(REAL_CONFIG_DIR);
  const base = { schemaVersion: 1, tool: 'scripts/verify-installer-shortcut.mjs', generatedAt, args: { ...opts }, host: { platform: process.platform, node: process.version, windowsRelease: os.release(), powershell51: PS51_EXE, user: process.env.USERNAME ?? null, computer: process.env.COMPUTERNAME ?? null, localAppData: LOCAL_APP_DATA, programFiles: PROGRAM_FILES, programData: PROGRAM_DATA, realConfigDir: REAL_CONFIG_DIR, realConfigDirExistedBefore: preflightConfigExisted }, iconsDir: ctx.iconDir };
  try {
    const inputs = { setup: fileInfo(opts.setup), msi: opts.msi ? fileInfo(opts.msi) : null, productExe: fileInfo(opts.productExe), iconIco: fileInfo(opts.iconIco) };
    base.inputs = inputs;
    const missing = [inputs.setup, inputs.productExe, inputs.iconIco, ...(opts.msi ? [inputs.msi] : [])].filter((x) => !x.exists).map((x) => x.path);
    if (missing.length) {
      ctx.steps.push({ phase: 'input', name: '校验输入文件', command: 'node fs.existsSync', args: [], startedAt: generatedAt, durationMs: 0, exitCode: 1, status: 'fail', detail: { missing } });
      const summary = { scope: opts.skipInstall ? 'static-only' : 'full', pass: false, acceptance11_2: 'fail', exitCode: 1, setupIconIsProductIcon: false, shortcutPath: null, shortcutTarget: null, shortcutTargetSha256: null, msiShortcutPath: null, msiShortcutTarget: null, checks: { static: null, nsis: null, msi: null }, failed: missing.map((p) => '缺少输入文件: ' + p), blocked: [], skipped: [], notes: ['输入文件缺失，未执行静态图标/安装验证。'], productExeSha256: inputs.productExe.sha256 ?? null };
      const report = finishReport(ctx, base, summary);
      printSummary(report);
      return report;
    }
    const staticRes = runStatic(ctx, inputs);
    ctx.steps.push({ phase: 'static', name: '静态检查判定（图标/配置）', command: 'verify-installer-shortcut static verdict', args: [], startedAt: new Date().toISOString(), durationMs: 0, exitCode: staticRes.pass ? 0 : 1, status: staticRes.pass ? 'pass' : 'fail', detail: { checks: staticRes.checks, msiIcon: staticRes.msiIcon } });
    const preflightSnap = await snapshot(ctx, 'preflight', '安装前状态快照（安装目录/开始菜单/卸载注册项/进程）', { hashExes: false, record: true });
    const blocking = existingInstallReasons(preflightSnap);
    const preflight = { snapshot: preflightSnap, existingInstallReasons: blocking, emptyResidualDirs: preflightSnap.installDirs.filter((d) => d.exists && asArray(d.entries).length === 0).map((d) => d.path), otherRelatedProcesses: preflightSnap.processes.filter((p) => !isInstalledLocationProcess(p)), realConfigDirExistedBefore: preflightConfigExisted };
    const nsis = await runNsisPhase(ctx, opts, inputs, staticRes, preflightSnap, blocking);
    const msi = await runMsiPhase(ctx, opts, inputs, staticRes, preflightSnap, blocking);
    const report = { ...base, static: staticRes, icons: { ...staticRes.icons, ...(nsis.icons ?? {}), ...(msi.icons ?? {}) }, preflight, install: { nsis, msi } };
    const summary = buildSummary(opts, staticRes, preflight, nsis, msi, inputs);
    finishReport(ctx, report, summary);
    printSummary(report);
    return report;
  } catch (err) {
    const summary = { scope: opts.skipInstall ? 'static-only' : 'full', pass: false, acceptance11_2: 'fail', exitCode: 1, setupIconIsProductIcon: false, shortcutPath: null, shortcutTarget: null, shortcutTargetSha256: null, msiShortcutPath: null, msiShortcutTarget: null, checks: { static: null, nsis: null, msi: null }, failed: ['unexpected-error: ' + clip(err.message, 500)], blocked: [], skipped: [], notes: ['脚本遇到未预期异常；如已开始安装，请检查安装目录/开始菜单/卸载注册项并手工清理。'], productExeSha256: base.inputs?.productExe?.sha256 ?? null };
    const report = { ...base, error: { message: err.message, stack: err.stack ?? '' } };
    finishReport(ctx, report, summary);
    printSummary(report);
    return report;
  } finally {
    try { rmSync(ctx.tmp, { recursive: true, force: true }); } catch { /* 临时目录被 WebView2 等占用时保留，不影响证据与退出码 */ }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let opts;
  try { opts = parseArgs(argv); } catch (err) { console.error('❌ 参数错误：' + err.message + '\n'); console.error(usage()); process.exit(2); }
  if (opts.help) { console.log(usage()); process.exit(0); }
  try {
    const report = await runVerify(opts);
    process.exitCode = report.summary?.exitCode ?? 1;
  } catch (err) {
    console.error('❌ 验收脚本异常：' + (err?.stack ?? err));
    process.exitCode = 1;
  }
}

await main();
