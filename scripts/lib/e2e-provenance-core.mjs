// M7 E2E provenance 的纯逻辑（无 IO；供 scripts/lib/e2e-provenance.mjs 与单测复用，P2-02）。
export const DEFAULT_PROVENANCE_REL = 'perf/m1-m7-remediation-exe-provenance-2026-12-30.json';
const SHA_RE = /^[0-9a-fA-F]{64}$/;
const COMMIT_RE = /^[0-9a-fA-F]{7,40}$/;

/** 不会进入 release 可执行文件的路径（测试/文档/证据/脚本/CI）；用于“构建提交 vs HEAD”等价判定。 */
const NON_RUNTIME_PREFIXES = ['tests/', 'docs/', 'perf/', 'scripts/', '.github/'];
const NON_RUNTIME_BASENAMES = new Set(['vitest.config.ts', 'vitest.perf.config.ts', 'eslint.config.js']);

/** 提交差异中的单个文件是否属于非运行时文件（不影响已构建 exe 的二进制内容）。 */
export function isNonRuntimeChange(file) {
  const p = String(file ?? '').replace(/\\/g, '/').trim();
  if (!p) return false;
  if (NON_RUNTIME_PREFIXES.some((prefix) => p.startsWith(prefix))) return true;
  if (NON_RUNTIME_BASENAMES.has(p)) return true;
  if (p.split('/').includes('tests')) return true;
  if (p.endsWith('.md')) return true;
  const base = p.split('/').pop() ?? p;
  return base.endsWith('_tests.rs') || base === 'tests.rs' || base.endsWith('.spec.ts') || base.endsWith('.spec.mjs');
}

export function normalizeSha256(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/^sha256:/i, '');
  return SHA_RE.test(clean) ? clean.toUpperCase() : null;
}

export function normalizeCommit(value) {
  if (typeof value !== 'string') return null;
  return COMMIT_RE.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** 取 --name value 或 --name=value；present 区分「未传」与「传了但缺值」。 */
function readOption(argv, name) {
  const eq = argv.find((a) => a.startsWith(name + '='));
  if (eq !== undefined) return { present: true, value: eq.slice(name.length + 1) };
  const i = argv.indexOf(name);
  if (i < 0) return { present: false, value: undefined };
  const next = argv[i + 1];
  return { present: true, value: next !== undefined && !next.startsWith('--') ? next : undefined };
}

/**
 * 解析 provenance 相关 CLI；其余参数（--exe/--json/--minutes 等）由各脚本自行处理。
 *
 * **默认强制校验**（P2-02 复评 I-6）：不传任何参数时按 `DEFAULT_PROVENANCE_REL` 校验 exe/commit，
 * 不匹配即失败；开发调试 `debug` exe 时显式传 `--record-only` 才降级为只记录。
 */
export function parseProvenanceArgs(argv = []) {
  const errors = [];
  const out = {
    requested: true,
    strict: false,
    recordOnly: false,
    defaultProvenance: false,
    provenancePath: null,
    expectExeSha256: null,
    expectExeBytes: null,
    expectCommit: null,
  };
  out.recordOnly = argv.includes('--record-only');
  out.strict = argv.includes('--strict-provenance');
  const prov = readOption(argv, '--provenance');
  if (prov.present) {
    out.requested = true;
    if (!prov.value) errors.push('--provenance 缺少路径参数');
    else out.provenancePath = prov.value;
  }
  const sha = readOption(argv, '--expect-exe-sha256');
  if (sha.present) {
    out.requested = true;
    const norm = normalizeSha256(sha.value ?? '');
    if (!norm) errors.push('--expect-exe-sha256 需要 64 位十六进制 SHA-256');
    else out.expectExeSha256 = norm;
  }
  const bytes = readOption(argv, '--expect-exe-bytes');
  if (bytes.present) {
    out.requested = true;
    const n = Number(bytes.value);
    if (!Number.isSafeInteger(n) || n <= 0) errors.push('--expect-exe-bytes 需要正整数字节数');
    else out.expectExeBytes = n;
  }
  const commit = readOption(argv, '--expect-commit');
  if (commit.present) {
    out.requested = true;
    const norm = normalizeCommit(commit.value ?? '');
    if (!norm) errors.push('--expect-commit 需要 7–40 位十六进制 commit（可短前缀）');
    else out.expectCommit = norm;
  }
  const explicit = out.strict || prov.present || sha.present || bytes.present || commit.present;
  if (out.recordOnly) {
    if (explicit) errors.push('--record-only 不能与 --provenance/--strict-provenance/--expect-* 同用');
    out.requested = false;
    out.strict = false;
    out.provenancePath = null;
    out.expectExeSha256 = null;
    out.expectExeBytes = null;
    out.expectCommit = null;
  } else {
    // 无任何显式期望时，默认按仓库内最新最终 provenance 强校验。
    out.requested = true;
    out.defaultProvenance = !explicit;
  }
  return { options: out, errors };
}

/** provenance JSON → 规范期望（exeSha256/exeBytes/codeCommit|sourceCommit/codeDirty）。 */
export function expectedFromProvenance(json) {
  const errors = [];
  const expected = {};
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { expected, errors: ['provenance JSON 顶层必须是对象'] };
  if (json.exeSha256 !== undefined) {
    const norm = normalizeSha256(json.exeSha256);
    if (!norm) errors.push('provenance.exeSha256 不是合法 SHA-256');
    else expected.exeSha256 = norm;
  }
  if (json.exeBytes !== undefined) {
    if (!Number.isSafeInteger(json.exeBytes) || json.exeBytes <= 0) errors.push('provenance.exeBytes 必须是正整数');
    else expected.exeBytes = json.exeBytes;
  }
  const commitRaw = json.codeCommit ?? json.sourceCommit;
  if (commitRaw !== undefined) {
    const norm = normalizeCommit(commitRaw);
    if (!norm) errors.push('provenance.codeCommit/sourceCommit 不是合法 commit');
    else expected.codeCommit = norm;
  }
  if (json.codeDirty !== undefined) {
    if (typeof json.codeDirty !== 'boolean') errors.push('provenance.codeDirty 必须是布尔值');
    else expected.codeDirty = json.codeDirty;
  }
  if (!errors.length && expected.exeSha256 === undefined && expected.exeBytes === undefined && expected.codeCommit === undefined) {
    errors.push('provenance 缺少可校验字段（exeSha256 / exeBytes / codeCommit）');
  }
  return { expected, errors };
}

export function expectedFromOptions(options) {
  const expected = {};
  if (options.expectExeSha256) expected.exeSha256 = options.expectExeSha256;
  if (options.expectExeBytes !== null && options.expectExeBytes !== undefined) expected.exeBytes = options.expectExeBytes;
  if (options.expectCommit) expected.codeCommit = options.expectCommit;
  return expected;
}

/** 逐项比对；返回中文可读的不匹配列表（空数组=通过）。短 commit 按前缀匹配。 */
export function compareExpected(actual, expected) {
  const mismatches = [];
  if (expected.exeSha256 !== undefined) {
    if (!actual.exeSha256) mismatches.push('exeSha256 无法计算（期望 ' + expected.exeSha256 + '）');
    else if (actual.exeSha256.toUpperCase() !== expected.exeSha256.toUpperCase()) mismatches.push('exeSha256 不匹配：期望 ' + expected.exeSha256 + '，实际 ' + actual.exeSha256);
  }
  if (expected.exeBytes !== undefined && actual.exeBytes !== expected.exeBytes) mismatches.push('exeBytes 不匹配：期望 ' + expected.exeBytes + '，实际 ' + actual.exeBytes);
  if (expected.codeCommit !== undefined) {
    if (!actual.codeCommit) mismatches.push('codeCommit 无法校验（无法读取 git HEAD；期望 ' + expected.codeCommit + '）');
    else {
      const exp = expected.codeCommit.toLowerCase();
      const act = actual.codeCommit.toLowerCase();
      const ok = exp.length === 40 ? act === exp : act.startsWith(exp);
      if (!ok) mismatches.push('codeCommit 不匹配：期望 ' + expected.codeCommit + '（' + (exp.length === 40 ? '完整' : '短前缀') + '），实际 ' + actual.codeCommit);
    }
  }
  if (expected.codeDirty !== undefined && actual.codeDirty !== expected.codeDirty) mismatches.push('codeDirty 不匹配：期望 ' + expected.codeDirty + '，实际 ' + actual.codeDirty);
  return mismatches;
}
