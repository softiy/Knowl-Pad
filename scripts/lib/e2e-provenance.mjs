#!/usr/bin/env node
// M7 E2E 运行期 provenance（P2-02）：自算 --exe 的 sha256/字节数与当前 git HEAD/dirty，
// 支持 --expect-exe-sha256 / --expect-exe-bytes / --expect-commit 或 provenance JSON 比对。
// 原则：默认只记录不强制（开发 debug exe / 历史 release 不被历史 provenance 卡死）；
// 显式传入期望参数、--provenance <path> 或 --strict-provenance 时，不匹配即 fail（非零退出）。
// 纯逻辑在 e2e-provenance-core.mjs（同一入口 re-export，脚本只需 import 本文件）。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  compareExpected,
  DEFAULT_PROVENANCE_REL,
  expectedFromOptions,
  expectedFromProvenance,
  normalizeCommit,
  normalizeSha256,
  parseProvenanceArgs,
} from './e2e-provenance-core.mjs';

export * from './e2e-provenance-core.mjs';

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex').toUpperCase();
}

export function readExeIdentity(exePath) {
  const bytes = readFileSync(exePath);
  return { exeSha256: sha256Hex(bytes), exeBytes: bytes.length };
}

function defaultRunGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 读 git HEAD / dirty / 仓库根；失败只记 warnings，由调用方决定是否致命（commit 期望无法满足会变 mismatch）。 */
export function readGitIdentity({ cwd = process.cwd(), runGit = defaultRunGit } = {}) {
  let codeCommit = null;
  let codeDirty = null;
  let repoRoot = null;
  const warnings = [];
  try {
    codeCommit = normalizeCommit(runGit(['rev-parse', 'HEAD'], cwd));
    if (!codeCommit) warnings.push('git rev-parse HEAD 输出不是合法 commit');
  } catch (err) {
    warnings.push('无法读取 git HEAD：' + (err instanceof Error ? err.message : String(err)));
  }
  try {
    const top = runGit(['rev-parse', '--show-toplevel'], cwd);
    repoRoot = top ? String(top).trim() : null;
  } catch (err) {
    warnings.push('无法读取 git 仓库根：' + (err instanceof Error ? err.message : String(err)));
  }
  try {
    codeDirty = runGit(['status', '--porcelain'], cwd).length > 0;
  } catch (err) {
    warnings.push('无法读取 git status：' + (err instanceof Error ? err.message : String(err)));
  }
  return { codeCommit, codeDirty, repoRoot, warnings };
}

/**
 * 运行期采集 + 校验（纯编排，IO 可注入便于单测）。
 * 默认按默认 provenance 强制校验；`--record-only` 才只记录实际 exeSha256/exeBytes/codeCommit/codeDirty。
 */
export function collectRunProvenance({
  exePath,
  argv = [],
  cwd = process.cwd(),
  readExe = readExeIdentity,
  readGit = readGitIdentity,
  loadProvenance = (file) => JSON.parse(readFileSync(file, 'utf8')),
  now = () => new Date().toISOString(),
} = {}) {
  const measuredAt = now();
  const errors = [];
  const warnings = [];
  const checks = [];
  const mismatches = [];
  let exeSha256 = null;
  let exeBytes = null;
  let codeCommit = null;
  let codeDirty = null;
  let repoRoot = cwd;
  try {
    const exe = readExe(exePath);
    exeSha256 = normalizeSha256(exe?.exeSha256);
    exeBytes = Number.isSafeInteger(exe?.exeBytes) ? exe.exeBytes : null;
    if (!exeSha256 || exeBytes === null) errors.push('无法计算 exe 的 sha256/字节数');
  } catch (err) {
    errors.push('读取 exe 失败：' + (err instanceof Error ? err.message : String(err)));
  }
  try {
    const git = readGit({ cwd }) ?? {};
    codeCommit = normalizeCommit(git.codeCommit);
    codeDirty = typeof git.codeDirty === 'boolean' ? git.codeDirty : null;
    repoRoot = git.repoRoot || cwd;
    if (Array.isArray(git.warnings)) warnings.push(...git.warnings);
    else if (git.error) warnings.push(String(git.error));
  } catch (err) {
    warnings.push('读取 git 信息失败：' + (err instanceof Error ? err.message : String(err)));
  }
  const parsed = parseProvenanceArgs(argv);
  errors.push(...parsed.errors);
  const options = parsed.options;
  const actual = { exeSha256, exeBytes, codeCommit, codeDirty };
  let provenancePath = null;
  if (options.provenancePath) provenancePath = path.resolve(cwd, options.provenancePath);
  else if (!options.recordOnly && (options.strict || options.defaultProvenance)) provenancePath = path.resolve(repoRoot, DEFAULT_PROVENANCE_REL);
  if (provenancePath) {
    try {
      const json = loadProvenance(provenancePath);
      const fromFile = expectedFromProvenance(json);
      if (fromFile.errors.length) errors.push(...fromFile.errors.map((e) => provenancePath + ': ' + e));
      else {
        const got = compareExpected(actual, fromFile.expected);
        checks.push({ source: 'provenance:' + provenancePath, expected: fromFile.expected, mismatches: got });
        mismatches.push(...got);
      }
    } catch (err) {
      errors.push('读取 provenance 失败（' + provenancePath + '）：' + (err instanceof Error ? err.message : String(err)));
    }
  }
  const argExpected = options.recordOnly ? {} : expectedFromOptions(options);
  if (Object.keys(argExpected).length > 0) {
    const got = compareExpected(actual, argExpected);
    checks.push({ source: 'cli', expected: argExpected, mismatches: got });
    mismatches.push(...got);
  }
  const enforced = options.requested;
  const mode = enforced ? (provenancePath ? (checks.some((c) => c.source === 'cli') ? 'provenance+expect' : 'provenance') : 'expect') : 'record-only';
  const failed = errors.length > 0 || (enforced && mismatches.length > 0);
  return { exePath: exePath ? path.resolve(exePath) : null, measuredAt, exeSha256, exeBytes, codeCommit, codeDirty, enforced, mode, provenancePath, checks, mismatches, errors, warnings, failed };
}

/** 归档 JSON 的 provenance 字段（顶层实际值 + provenanceCheck 明细）。 */
export function reportProvenance(result) {
  if (!result) return {};
  return {
    exeSha256: result.exeSha256,
    exeBytes: result.exeBytes,
    codeCommit: result.codeCommit,
    sourceCommit: result.codeCommit,
    codeDirty: result.codeDirty,
    measuredAt: result.measuredAt,
    provenanceCheck: {
      mode: result.mode,
      enforced: result.enforced,
      matched: result.enforced ? !result.failed : null,
      provenancePath: result.provenancePath,
      checks: result.checks,
      mismatches: result.mismatches,
      errors: result.errors,
      warnings: result.warnings,
    },
  };
}

export function formatProvenanceFailure(result) {
  if (!result?.failed) return null;
  const lines = [];
  for (const e of result.errors ?? []) lines.push('错误：' + e);
  for (const m of result.mismatches ?? []) lines.push('不匹配：' + m);
  const actual = 'exeSha256=' + (result.exeSha256 ?? 'null') + ' exeBytes=' + (result.exeBytes ?? 'null') + ' codeCommit=' + (result.codeCommit ?? 'null') + ' codeDirty=' + (result.codeDirty ?? 'null');
  return 'E2E provenance 校验失败（mode=' + result.mode + '；' + actual + '）' + (lines.length ? '：\n  - ' + lines.join('\n  - ') : '');
}
