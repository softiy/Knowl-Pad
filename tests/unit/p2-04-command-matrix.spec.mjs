// P2-04 / DEBT-14：校验 74 命令覆盖矩阵的可核查性（不替代门禁 17，也不重跑被引用的测试）。
// 检查：命令集与当前 Rust 源码一致；每条引用真实存在；status 与证据级别一致；缺口与去向必须写明。
// 2026-12-31：矩阵续补轮（仅改测试文件，不改运行时/Cargo；缺口去向 M8/M9）。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MATRIX_PATH = join(ROOT, 'perf', 'p2-04-command-matrix-2026-12-31.json');
const matrix = JSON.parse(readFileSync(MATRIX_PATH, 'utf8'));
const LEVELS = new Set(Object.keys(matrix.levelLegend));
const CMD_LEVELS = new Set(['command', 'command-impl']);

function walk(dir, ext, out = []) {
  for (const e of readdirSafe(dir)) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}
function readdirSafe(dir) { return readdirSync(dir, { withFileTypes: true }); }

function rustCommands() {
  const found = [];
  for (const file of walk(join(ROOT, 'src-tauri', 'src'), '.rs')) {
    const rel = file.replaceAll('\\', '/');
    if (rel.includes('_tests.rs') || /\/tests\//.test(rel)) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/#\[tauri::command(?:\s*\([^)]*\))?\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\s*\(/g)) found.push(m[1]);
  }
  return found;
}

function testNameExists(ref) {
  const idx = ref.indexOf('::');
  if (idx < 0) return false;
  const file = join(ROOT, ref.slice(0, idx));
  if (!existsSync(file)) return false;
  const name = ref.slice(idx + 2);
  const text = readFileSync(file, 'utf8');
  return new RegExp('\\bfn\\s+' + name + '\\s*\\(').test(text);
}

describe('P2-04 / DEBT-14 命令覆盖矩阵', () => {
  it('矩阵覆盖当前全部 Rust 命令（逐条一致、无重复、无遗漏）', () => {
    const repo = rustCommands();
    const names = matrix.commands.map((c) => c.command);
    expect(new Set(repo).size).toBe(repo.length);
    expect(names.length).toBe(new Set(names).size);
    expect([...names].sort()).toEqual([...repo].sort());
    expect(matrix.commands.length).toBe(74);
    expect(matrix.summary.totalCommands).toBe(74);
  });

  it('每条证据引用都指向真实存在的测试且 level 合法', () => {
    let refs = 0;
    for (const c of matrix.commands) {
      for (const side of ['positive', 'negative']) {
        expect(Array.isArray(c[side]), `${c.command}.${side} 应是数组`).toBe(true);
        for (const e of c[side]) {
          refs += 1;
          expect(LEVELS.has(e.level), `${c.command} 的 level 非法：${e.level}`).toBe(true);
          expect(typeof e.ref).toBe('string');
          expect(testNameExists(e.ref), `引用不存在：${e.ref}`).toBe(true);
        }
      }
    }
    expect(refs).toBe(matrix.summary.evidenceRefs);
    expect(matrix.unresolvedRefs).toEqual([]);
    expect(matrix.summary.unresolvedRefs).toBe(0);
  });

  it('status 与证据级别自洽：covered 必须有命令层正/错证据，partial/gap 必须写明缺口', () => {
    const counts = { covered: 0, partial: 0, gap: 0 };
    const destinations = { M8: 0, M9: 0 };
    for (const c of matrix.commands) {
      expect(['covered', 'partial', 'gap']).toContain(c.status);
      const clp = c.positive.some((e) => CMD_LEVELS.has(e.level));
      const cln = c.negative.some((e) => CMD_LEVELS.has(e.level));
      expect(c.commandLayer, `${c.command} 缺 commandLayer`).toEqual({ positive: clp, negative: cln });
      if (c.status === 'covered') {
        expect(clp, `${c.command} 标 covered 但正向未到命令层`).toBe(true);
        if (!c.infallible) expect(cln, `${c.command} 标 covered 但错误未到命令层`).toBe(true);
      } else {
        expect(c.gaps.length, `${c.command} 为 ${c.status} 必须在 gaps 写明缺口`).toBeGreaterThan(0);
        expect(typeof c.suggestion, `${c.command} 缺建议去向`).toBe('string');
        expect(c.suggestion.length).toBeGreaterThan(0);
        expect(typeof c.destination, `${c.command} 为 ${c.status} 必须写明去向（M8/M9）`).toBe('string');
        expect(c.destination.length, `${c.command} 的去向不能为空`).toBeGreaterThan(0);
        expect(/^M[89]/.test(c.destination), `${c.command} 的去向必须以 M8/M9 开头：${c.destination}`).toBe(true);
        destinations[c.destination.startsWith('M9') ? 'M9' : 'M8'] += 1;
        if (c.status === 'gap') expect(c.positive.length + c.negative.length).toBe(0);
      }
      counts[c.status] += 1;
    }
    expect(counts.covered).toBe(matrix.summary.covered);
    expect(counts.partial).toBe(matrix.summary.partial);
    expect(counts.gap).toBe(matrix.summary.gap);
    expect(matrix.summary.withPositive).toBe(matrix.commands.filter((c) => c.positive.length > 0).length);
    expect(matrix.summary.withNegative).toBe(matrix.commands.filter((c) => c.negative.length > 0).length);
    expect(matrix.summary.infallibleCommands).toBe(matrix.commands.filter((c) => c.infallible).length);
    expect(matrix.summary.byDestination).toEqual(destinations);
    expect(destinations.M8 + destinations.M9).toBe(counts.partial + counts.gap);
  });

  it('新增测试已登记且真实存在（不把测试数写成走过场）', () => {
    expect(matrix.testsAdded.length).toBe(matrix.summary.testsAdded);
    for (const ref of matrix.testsAdded) expect(testNameExists(ref), `新增测试不存在：${ref}`).toBe(true);
    for (const c of matrix.commands) expect(existsSync(join(ROOT, c.rustSource)), `rustSource 不存在：${c.rustSource}`).toBe(true);
  });
});
