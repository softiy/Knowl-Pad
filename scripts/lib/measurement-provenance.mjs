#!/usr/bin/env node
// 测量脚本 provenance（NFR-PERF-12 / NFR-PERF-04/13/14 共用，2026-12-30）。
// 为性能/资源证据补齐：exe 路径 + sha256 + 字节数 + 代码 commit + dirty + 测量时间 + 机器档案。
// 复用 M7 E2E 的 e2e-provenance（自算 exe hash 与 git 状态，支持 --expect-* / --provenance 强制校验）。
// 默认 record-only：只记录实际值；显式传 --expect-* / --provenance / --strict-provenance 时不匹配即 fail。
import os from 'node:os';
import process from 'node:process';
import { collectRunProvenance, readGitIdentity, reportProvenance } from './e2e-provenance.mjs';

function machine() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? null,
    cpuCount: cpus.length,
    totalMemBytes: os.totalmem(),
    hostname: os.hostname(),
    note: '开发机/非基准机（除非报告另行声明）；数字只在本机可比',
  };
}

/** 采集一次测量运行的 provenance。exePath 为空时只记录源码 commit/dirty/时间/机器（cargo test 类采样器）。 */
export function collectMeasurementProvenance({ exePath = null, argv = [], cwd = process.cwd(), label = 'measurement' } = {}) {
  const measuredAt = new Date().toISOString();
  if (exePath) {
    const run = collectRunProvenance({ exePath, argv, cwd, now: () => measuredAt });
    const reported = reportProvenance(run);
    return {
      label,
      kind: 'app-exe',
      exePath: run.exePath,
      exeSha256: reported.exeSha256,
      exeBytes: reported.exeBytes,
      codeCommit: reported.codeCommit,
      sourceCommit: reported.sourceCommit,
      codeDirty: reported.codeDirty,
      measuredAt: reported.measuredAt,
      machine: machine(),
      provenanceCheck: reported.provenanceCheck,
      failed: run.failed,
      errors: run.errors,
      warnings: run.warnings,
    };
  }
  const warnings = [];
  let codeCommit = null;
  let codeDirty = null;
  let repoRoot = cwd;
  try {
    const git = readGitIdentity({ cwd }) ?? {};
    codeCommit = git.codeCommit ?? null;
    codeDirty = typeof git.codeDirty === 'boolean' ? git.codeDirty : null;
    repoRoot = git.repoRoot || cwd;
    if (Array.isArray(git.warnings)) warnings.push(...git.warnings);
  } catch (err) {
    warnings.push('读取 git 信息失败：' + (err instanceof Error ? err.message : String(err)));
  }
  return {
    label,
    kind: 'source-only',
    exePath: null,
    exeSha256: null,
    exeBytes: null,
    codeCommit,
    sourceCommit: codeCommit,
    codeDirty,
    measuredAt,
    repoRoot,
    machine: machine(),
    provenanceCheck: { mode: 'record-only', enforced: false, matched: null, provenancePath: null, checks: [], mismatches: [], errors: [], warnings },
    failed: false,
    errors: [],
    warnings,
  };
}

export function formatMeasurementProvenanceFailure(p) {
  if (!p?.failed) return null;
  const lines = [...(p.errors ?? [])];
  for (const c of p.provenanceCheck?.checks ?? []) lines.push(...(c.mismatches ?? []));
  return 'provenance 校验失败：' + lines.join('；');
}
