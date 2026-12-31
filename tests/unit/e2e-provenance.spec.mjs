// M7 E2E provenance helper 的纯函数/自检（P2-02）：不依赖真实 exe、真实 git 或真实 E2E。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectRunProvenance,
  compareExpected,
  DEFAULT_PROVENANCE_REL,
  expectedFromProvenance,
  formatProvenanceFailure,
  isNonRuntimeChange,
  normalizeCommit,
  normalizeSha256,
  parseProvenanceArgs,
  readExeIdentity,
  readCommitDelta,
  readGitIdentity,
  reportProvenance,
  sha256Hex,
} from '../../scripts/lib/e2e-provenance.mjs';

const SHA_A = 'A'.repeat(64);
const SHA_B = 'B'.repeat(64);
const COMMIT = '1acf7eef8b331b2d3d1937ea7353ee72476594cb';
const NOW = '2026-12-30T12:00:00.000Z';

const fakeIo = (over = {}) => {
  const calls = { load: [] };
  return {
    calls,
    readExe: () => ({ exeSha256: SHA_A, exeBytes: 1234 }),
    readGit: () => ({ codeCommit: COMMIT, codeDirty: false, repoRoot: '/repo', warnings: [] }),
    loadProvenance: (file) => { calls.load.push(file); return { exeSha256: SHA_A, exeBytes: 1234, codeCommit: COMMIT }; },
    now: () => NOW,
    cwd: '/work',
    ...over,
  };
};

const collect = (argv, io = fakeIo()) => collectRunProvenance({ exePath: '/tmp/knowl-pad.exe', argv, ...io });

describe('sha256Hex / normalizeSha256 / normalizeCommit', () => {
  it('sha256Hex computes uppercase sha256', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe('BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD');
  });
  it('normalizeSha256 accepts case/prefix and rejects invalid', () => {
    expect(normalizeSha256('sha256:' + SHA_A.toLowerCase())).toBe(SHA_A);
    expect(normalizeSha256(' ' + SHA_B + ' ')).toBe(SHA_B);
    for (const bad of [undefined, null, '', 'abc', 'g'.repeat(64), SHA_A + '0']) expect(normalizeSha256(bad)).toBeNull();
  });
  it('normalizeCommit accepts 7–40 hex and lowercases', () => {
    expect(normalizeCommit('1ACF7EE')).toBe('1acf7ee');
    expect(normalizeCommit(COMMIT.toUpperCase())).toBe(COMMIT);
    for (const bad of [undefined, null, '', 'abc', '1acf7e', 'z'.repeat(40), COMMIT + '0']) expect(normalizeCommit(bad)).toBeNull();
  });
});

  it('isNonRuntimeChange allows tests/docs/evidence/scripts only', () => {
    for (const p of ['tests/unit/a.spec.ts', 'docs/a.md', 'perf/a.json', 'scripts/lib/x.mjs', '.github/workflows/ci.yml', 'README.md', 'crates/kp-domain/src/path_guard_tests.rs', 'src-tauri/src/commands/note_tests.rs', 'vitest.config.ts', 'eslint.config.js']) {
      expect(isNonRuntimeChange(p), p).toBe(true);
    }
    for (const p of ['crates/kp-domain/src/path_guard.rs', 'src-tauri/src/commands/note.rs', 'src/core/ipc/commands.ts', 'Cargo.lock', 'package.json', 'src-tauri/capabilities/default.json']) {
      expect(isNonRuntimeChange(p), p).toBe(false);
    }
  });
  it('readCommitDelta: ancestor + non-runtime-only is equivalent; runtime change is not', () => {
    const runGit = (args) => {
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'diff') return 'tests/unit/a.spec.ts\ndocs/a.md\n';
      throw new Error('unexpected ' + args.join(' '));
    };
    expect(readCommitDelta({ expectedCommit: COMMIT, headCommit: 'f'.repeat(40), runGit })).toMatchObject({ ancestor: true, runtimeChanges: [] });
    const badGit = (args) => {
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'diff') return 'tests/a.spec.ts\nsrc/core/ipc/commands.ts\n';
      throw new Error('unexpected');
    };
    expect(readCommitDelta({ expectedCommit: COMMIT, headCommit: 'f'.repeat(40), runGit: badGit }).runtimeChanges).toEqual(['src/core/ipc/commands.ts']);
    const notAncestor = () => { throw new Error('not ancestor'); };
    expect(readCommitDelta({ expectedCommit: COMMIT, headCommit: 'f'.repeat(40), runGit: notAncestor })).toMatchObject({ ancestor: false });
  });
describe('parseProvenanceArgs', () => {
  it('enforces default provenance when no option is given; --record-only opts out', () => {
    const { options, errors } = parseProvenanceArgs(['--exe', 'target/release/knowl-pad.exe', '--json', 'out.json']);
    expect(errors).toEqual([]);
    expect(options.requested).toBe(true);
    expect(options.strict).toBe(false);
    expect(options.defaultProvenance).toBe(true);
    expect(options.recordOnly).toBe(false);
    const dev = parseProvenanceArgs(['--record-only']);
    expect(dev.errors).toEqual([]);
    expect(dev.options).toMatchObject({ requested: false, recordOnly: true, defaultProvenance: false });
    expect(parseProvenanceArgs(['--record-only', '--provenance', 'x.json']).errors.length).toBeGreaterThan(0);
  });
  it('parses space and = forms, normalizes values', () => {
    const { options, errors } = parseProvenanceArgs(['--expect-exe-sha256', SHA_A.toLowerCase(), '--expect-exe-bytes=1234', '--expect-commit', '1ACF7EE']);
    expect(errors).toEqual([]);
    expect(options.requested).toBe(true);
    expect(options.expectExeSha256).toBe(SHA_A);
    expect(options.expectExeBytes).toBe(1234);
    expect(options.expectCommit).toBe('1acf7ee');
  });
  it('parses provenance path and strict flag', () => {
    expect(parseProvenanceArgs(['--provenance', 'perf/x.json']).options.provenancePath).toBe('perf/x.json');
    expect(parseProvenanceArgs(['--provenance=perf/y.json']).options.provenancePath).toBe('perf/y.json');
    expect(parseProvenanceArgs(['--strict-provenance'])).toMatchObject({ errors: [], options: { strict: true, requested: true, provenancePath: null } });
  });
  it('reports missing/invalid values and marks requested', () => {
    for (const argv of [
      ['--provenance', '--strict-provenance'],
      ['--expect-exe-sha256'],
      ['--expect-exe-sha256', 'not-a-sha'],
      ['--expect-exe-bytes', '0'],
      ['--expect-exe-bytes=abc'],
      ['--expect-commit', 'abc'],
    ]) {
      const { options, errors } = parseProvenanceArgs(argv);
      expect(errors.length, JSON.stringify(argv)).toBeGreaterThan(0);
      expect(options.requested).toBe(true);
    }
  });
});

describe('expectedFromProvenance', () => {
  it('normalizes provenance fields and supports sourceCommit fallback', () => {
    expect(expectedFromProvenance({ exeSha256: SHA_A, exeBytes: 14817792, codeCommit: COMMIT, codeDirty: false })).toEqual({
      expected: { exeSha256: SHA_A, exeBytes: 14817792, codeCommit: COMMIT, codeDirty: false },
      errors: [],
    });
    expect(expectedFromProvenance({ sourceCommit: '1ACF7EE' }).expected).toEqual({ codeCommit: '1acf7ee' });
    expect(expectedFromProvenance({ sourceCommit: COMMIT, codeCommit: '1acf7ee' }).expected.codeCommit).toBe('1acf7ee');
  });
  it('flags non-object, missing identity fields and bad types', () => {
    for (const bad of [null, [], 'x', {}, { note: 'only' }, { exeSha256: 'x' }, { exeBytes: -1 }, { codeCommit: 'zz' }, { codeDirty: 'yes' }]) {
      expect(expectedFromProvenance(bad).errors.length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
  });
});

describe('compareExpected', () => {
  const actual = { exeSha256: SHA_A, exeBytes: 1234, codeCommit: COMMIT, codeDirty: false };
  it('passes on exact/short-prefix matches (case-insensitive)', () => {
    expect(compareExpected(actual, { exeSha256: SHA_A.toLowerCase(), exeBytes: 1234, codeCommit: '1ACF7EE', codeDirty: false })).toEqual([]);
    expect(compareExpected(actual, { codeCommit: COMMIT.toUpperCase() })).toEqual([]);
  });
  it('reports each mismatch with readable message', () => {
    const m = compareExpected(actual, { exeSha256: SHA_B, exeBytes: 12, codeCommit: '0000000', codeDirty: true });
    expect(m).toHaveLength(4);
    expect(m.join('\n')).toContain('exeSha256 不匹配');
    expect(m.join('\n')).toContain('exeBytes 不匹配');
    expect(m.join('\n')).toContain('codeCommit 不匹配');
    expect(m.join('\n')).toContain('codeDirty 不匹配');
  });
  it('treats missing git HEAD as mismatch when commit expected', () => {
    const m = compareExpected({ ...actual, codeCommit: null }, { codeCommit: COMMIT });
    expect(m).toHaveLength(1);
    expect(m[0]).toContain('codeCommit 无法校验');
  });
});

describe('collectRunProvenance / reportProvenance / formatProvenanceFailure', () => {
  it('record-only opt-out: debug exe differing from historical provenance does NOT fail', () => {
    const r = collect(['--record-only'], fakeIo());
    expect(r.enforced).toBe(false);
    expect(r.mode).toBe('record-only');
    expect(r.failed).toBe(false);
    expect(r.provenancePath).toBeNull();
    expect(r.checks).toEqual([]);
    const fields = reportProvenance(r);
    expect(fields).toMatchObject({ exeSha256: SHA_A, exeBytes: 1234, codeCommit: COMMIT, sourceCommit: COMMIT, codeDirty: false, measuredAt: NOW });
    expect(fields.provenanceCheck).toMatchObject({ mode: 'record-only', enforced: false, matched: null, provenancePath: null });
    expect(formatProvenanceFailure(r)).toBeNull();
  });
  it('default provenance with older build commit passes only when diff is non-runtime (docs/tests)', () => {
    const provenance = { exeSha256: SHA_A, exeBytes: 1234, codeCommit: 'abcdef1234567890abcdef1234567890abcdef12' };
    const ok = collect([], fakeIo({ loadProvenance: () => provenance, readDelta: () => ({ ancestor: true, files: ['docs/a.md', 'tests/x.spec.ts'], runtimeChanges: [] }) }));
    expect(ok).toMatchObject({ enforced: true, mode: 'provenance', failed: false, mismatches: [] });
    expect(ok.warnings.join('\n')).toContain('构建等价');
    const runtime = collect([], fakeIo({ loadProvenance: () => provenance, readDelta: () => ({ ancestor: true, files: ['src/core/a.ts'], runtimeChanges: ['src/core/a.ts'] }) }));
    expect(runtime.failed).toBe(true);
    expect(runtime.mismatches[0]).toContain('codeCommit');
    const notAncestor = collect([], fakeIo({ loadProvenance: () => provenance, readDelta: () => ({ ancestor: false, files: [], runtimeChanges: [] }) }));
    expect(notAncestor.failed).toBe(true);
  });
  it('default mode enforces the default provenance and fails on mismatch', () => {
    const bad = collect([], fakeIo({ loadProvenance: () => ({ exeSha256: SHA_B, exeBytes: 1234, codeCommit: COMMIT }) }));
    expect(bad.enforced).toBe(true);
    expect(bad.mode).toBe('provenance');
    expect(bad.failed).toBe(true);
    expect(bad.mismatches[0]).toContain('exeSha256');
    expect(formatProvenanceFailure(bad)).toContain('E2E provenance 校验失败');
    const ok = collect([], fakeIo());
    expect(ok).toMatchObject({ enforced: true, mode: 'provenance', failed: false });
  });
  it('explicit --expect-* matching passes; mismatch fails with nonzero-worthy error', () => {
    const ok = collect(['--expect-exe-sha256', SHA_A.toLowerCase(), '--expect-exe-bytes', '1234', '--expect-commit', '1acf7ee']);
    expect(ok).toMatchObject({ enforced: true, mode: 'expect', failed: false, mismatches: [] });
    expect(ok.checks[0].source).toBe('cli');
    expect(reportProvenance(ok).provenanceCheck.matched).toBe(true);
    const bad = collect(['--expect-exe-sha256', SHA_B]);
    expect(bad.failed).toBe(true);
    expect(bad.mismatches[0]).toContain('exeSha256 不匹配');
    expect(formatProvenanceFailure(bad)).toContain('E2E provenance 校验失败');
    expect(reportProvenance(bad).provenanceCheck.matched).toBe(false);
  });
  it('--provenance compares and fails on mismatch; matched when equal', () => {
    const ok = collect(['--provenance', 'perf/p.json']);
    expect(ok.calls?.load).toBeUndefined();
    expect(ok).toMatchObject({ enforced: true, mode: 'provenance', failed: false });
    expect(ok.provenancePath).toBe(path.resolve('/work', 'perf/p.json'));
    const io = fakeIo();
    const bad = collect(['--provenance=perf/p.json'], fakeIo({ loadProvenance: (file) => { io.calls.load.push(file); return { exeSha256: SHA_B, exeBytes: 1234, codeCommit: COMMIT }; } }));
    expect(bad.failed).toBe(true);
    expect(bad.mismatches[0]).toContain('exeSha256');
    expect(io.calls.load).toEqual([path.resolve('/work', 'perf/p.json')]);
  });
  it('--strict-provenance loads the default provenance relative to git repo root', () => {
    const calls = [];
    const r = collect(['--strict-provenance'], fakeIo({ cwd: '/work/sub', loadProvenance: (file) => { calls.push(file); return { exeSha256: SHA_A, exeBytes: 1234, codeCommit: COMMIT }; } }));
    expect(calls).toEqual([path.resolve('/repo', DEFAULT_PROVENANCE_REL)]);
    expect(r).toMatchObject({ enforced: true, mode: 'provenance', failed: false });
  });
  it('missing/unreadable/invalid provenance fails in strict mode', () => {
    const missing = collect(['--provenance', 'missing.json'], fakeIo({ loadProvenance: () => { throw new Error('ENOENT'); } }));
    expect(missing.failed).toBe(true);
    expect(missing.errors.join('\n')).toContain('读取 provenance 失败');
    expect(formatProvenanceFailure(missing)).toContain('读取 provenance 失败');
    const invalid = collect(['--provenance', 'x.json'], fakeIo({ loadProvenance: () => ({ note: 'no identity' }) }));
    expect(invalid.failed).toBe(true);
    expect(invalid.errors.join('\n')).toContain('缺少可校验字段');
  });
  it('combines provenance + cli expectations (mode provenance+expect)', () => {
    const r = collect(['--provenance', 'p.json', '--expect-commit', '1acf7ee'], fakeIo());
    expect(r.mode).toBe('provenance+expect');
    expect(r.checks.map((c) => c.source.startsWith('provenance:') ? 'provenance' : c.source)).toEqual(['provenance', 'cli']);
    expect(r.failed).toBe(false);
    const bad = collect(['--provenance', 'p.json', '--expect-commit', '0000000'], fakeIo());
    expect(bad.failed).toBe(true);
  });
  it('git unavailable: record-only warns, --expect-commit fails, exe-hash-only still passes', () => {
    const io = fakeIo({ readGit: () => ({ codeCommit: null, codeDirty: null, repoRoot: null, warnings: ['无法读取 git HEAD：git missing'] }) });
    const record = collect(['--record-only'], io);
    expect(record.failed).toBe(false);
    expect(record.warnings).toContain('无法读取 git HEAD：git missing');
    expect(reportProvenance(record)).toMatchObject({ codeCommit: null, sourceCommit: null, codeDirty: null });
    const commitFail = collect(['--expect-commit', '1acf7ee'], io);
    expect(commitFail.failed).toBe(true);
    expect(commitFail.mismatches.join('\n')).toContain('codeCommit 无法校验');
    const shaOnly = collect(['--expect-exe-sha256', SHA_A], io);
    expect(shaOnly.failed).toBe(false);
    expect(shaOnly.warnings).toContain('无法读取 git HEAD：git missing');
  });
  it('unreadable exe fails even in record-only mode', () => {
    const r = collect(['--record-only'], fakeIo({ readExe: () => { throw new Error('EACCES'); } }));
    expect(r.failed).toBe(true);
    expect(r.errors.join('\n')).toContain('读取 exe 失败');
    expect(formatProvenanceFailure(r)).toContain('读取 exe 失败');
  });
});

describe('real (non-exe) IO helpers', () => {
  it('readExeIdentity hashes file bytes and size', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kp-prov-test-'));
    try {
      const file = path.join(dir, 'fake.exe');
      writeFileSync(file, Buffer.from('abc'));
      expect(readExeIdentity(file)).toEqual({ exeSha256: sha256Hex(Buffer.from('abc')), exeBytes: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('readGitIdentity parses injected git outputs and captures failures as warnings', () => {
    const clean = readGitIdentity({ cwd: '/repo', runGit: (args) => ({ 'rev-parse HEAD': '1ACF7EE' + '0'.repeat(33), 'rev-parse --show-toplevel': '/repo', 'status --porcelain': '' })[args.join(' ')] });
    expect(clean).toEqual({ codeCommit: '1acf7ee' + '0'.repeat(33), codeDirty: false, repoRoot: '/repo', warnings: [] });
    const dirty = readGitIdentity({ cwd: '/repo', runGit: (args) => ({ 'rev-parse HEAD': COMMIT, 'rev-parse --show-toplevel': '/repo', 'status --porcelain': ' M src/a.ts' })[args.join(' ')] });
    expect(dirty.codeDirty).toBe(true);
    const broken = readGitIdentity({ cwd: '/repo', runGit: () => { throw new Error('git missing'); } });
    expect(broken.codeCommit).toBeNull();
    expect(broken.codeDirty).toBeNull();
    expect(broken.warnings.length).toBe(3);
  });
});
