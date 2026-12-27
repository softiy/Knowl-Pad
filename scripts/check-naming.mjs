#!/usr/bin/env node
// 门禁 13：命名一致性检查（DEBT-39 / D-67：注释感知，注释中的禁令字样不再误报）。
// 真阳性（真实产品名 / 错误包名 / 错误数据目录）仍报红；无“加白名单/关检查”。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const ROOTS = ['src', 'src-tauri/src', 'tests', 'scripts', 'docs'];
const EXCLUDED_NAMES = new Set(['Knowl-Pad-PRD.md', 'Knowl-Pad-完整技术方案.md', 'AGENTS.md', 'check-naming.mjs']);
const FORBIDDEN = [
  ['KnowlPad', '产品名应为 Knowl Pad（带空格）'],
  ['knowlPad', '产品名/标识符不得写小驼峰'],
  ['Knowl-pad', '产品名语境不得写 Knowl-pad'],
  ['.knowl-pad', '数据目录应为 .knowlpad（无分隔符）'],
  ['.knowl_pad', '数据目录应为 .knowlpad（无分隔符）'],
];

function excluded(rel) {
  const p = rel.replaceAll(sep, '/');
  return p.split('/').some((s) => ['node_modules', 'target', 'dist'].includes(s) || s.startsWith('dist-'))
    || EXCLUDED_NAMES.has(basename(p));
}

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (excluded(relative(process.cwd(), full))) continue;
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function blankRanges(source, ranges) {
  const chars = source.split('');
  for (const [start, end] of ranges) {
    for (let i = start; i < end; i += 1) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  }
  return chars.join('');
}

function maskTsComments(source) {
  // 不能用裸 scanner：正则字面量里的 `//` / `/*` 会被当成注释，从而屏蔽后面真实违规。
  // 用 TS AST 的词法树（含 punctuation token）取 comment trivia，解析器知道 regex 与除法的区别。
  const sf = ts.createSourceFile('virtual.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ranges = [];
  const seen = new Set();
  const add = (list) => {
    for (const c of list ?? []) {
      const key = c.pos + '/' + c.end;
      if (!seen.has(key)) { seen.add(key); ranges.push([c.pos, c.end]); }
    }
  };
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(source, node.pos));
    add(ts.getTrailingCommentRanges(source, node.end));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return blankRanges(source, ranges);
}

function maskVueComments(source) {
  const scriptsMasked = source.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_m, open, body, close) => open + maskTsComments(body) + close);
  return scriptsMasked.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, ' '));
}

function maskRustComments(source) {
  const ranges = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('//', i)) {
      let j = source.indexOf('\n', i); if (j < 0) j = source.length;
      ranges.push([i, j]); i = j; continue;
    }
    if (source.startsWith('/*', i)) {
      let depth = 1, j = i + 2;
      while (j < source.length && depth > 0) {
        if (source.startsWith('/*', j)) { depth += 1; j += 2; }
        else if (source.startsWith('*/', j)) { depth -= 1; j += 2; }
        else j += 1;
      }
      ranges.push([i, j]); i = j; continue;
    }
    if (source[i] === '"' ) {
      let j = i + 1; while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === '"') { j += 1; break; }
        j += 1;
      }
      i = j; continue;
    }
    if (source[i] === 'r' && (source[i + 1] === '"' || source[i + 1] === '#')) {
      let j = i + 1, hashes = 0; while (source[j] === '#') { hashes += 1; j += 1; }
      if (source[j] === '"') {
        const end = source.indexOf('"' + '#'.repeat(hashes), j + 1);
        if (end >= 0) { i = end + 1 + hashes; continue; }
      }
    }
    if (source[i] === "'") {
      if (source[i + 1] === '\\') { const end = source.indexOf("'", i + 2); if (end >= 0) { i = end + 1; continue; } }
      else if (source[i + 2] === "'") { i += 3; continue; }
    }
    i += 1;
  }
  return blankRanges(source, ranges);
}

export function scanText(raw, file) {
  const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
  let text = raw;
  if (ext === '.vue') text = maskVueComments(raw);
  else if (ext === '.rs') text = maskRustComments(raw);
  else if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') text = maskTsComments(raw);
  const hits = [];
  const lineOf = (index) => text.slice(0, index).split('\n').length;
  for (const [token, reason] of FORBIDDEN) {
    let at = text.indexOf(token);
    while (at >= 0) { hits.push({ file, line: lineOf(at), token, reason }); at = text.indexOf(token, at + token.length); }
  }
  for (const m of text.matchAll(/"name"\s*[:=]\s*"knowl_pad"|^name\s*=\s*"knowl_pad"/gm)) {
    hits.push({ file, line: lineOf(m.index), token: 'knowl_pad', reason: '包名/crate 名应为 knowl-pad 而非 knowl_pad' });
  }
  return hits;
}

function selfTest() {
  const cases = [
    ['注释里的 KnowlPad 不报', '// KnowlPad\nconst x = 1;', false],
    ['TS 字符串里的 KnowlPad 必须报', "const x = 'KnowlPad';", true],
    ['Rust 注释里的 .knowl-pad 不报', '// .knowl-pad\nfn x() {}', false],
    ['Rust 字符串里的 KnowlPad 必须报', 'fn x() { let _ = "KnowlPad"; }', true],
    ['Rust raw string 里的 KnowlPad 必须报', 'fn x() { let _ = r#"KnowlPad"#; }', true],
    ['Vue 模板里的 KnowlPad 必须报', '<template>KnowlPad</template>', true],
    ['Vue HTML 注释里的 KnowlPad 不报', '<!-- KnowlPad --><template>x</template>', false],
    ['错误包名必须报', '"name": "knowl_pad"', true],
    ['合法 Rust 模块名不报', 'use knowl_pad::state;', false],
    ['TS regex 中的 // 不应让后面 KnowlPad 漏报', 'const r = /https?:\\/\\/example/; const x = "KnowlPad";', true],
    ['TS 除法之后的注释仍应屏蔽', 'const q = a / b; // KnowlPad', false],
  ];
  let pass = 0;
  for (const [name, source, want] of cases) {
    const got = scanText(source, name.includes('Vue') ? 'x.vue' : name.includes('Rust') || name.includes('raw') ? 'x.rs' : 'x.ts').length > 0;
    if (got === want) pass += 1; else console.error('❌ 自检失败：' + name + '，期望 ' + want);
  }
  console.log('self-test ' + pass + '/' + cases.length + ' 通过');
  return pass === cases.length;
}

if (process.argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);

const files = ROOTS.filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } }).flatMap((d) => walk(d));
if (files.length === 0) { console.error('❌ 未扫描到待检查文件，门禁不可判定'); process.exit(2); }
const violations = [];
for (const file of files) {
  const buf = readFileSync(file);
  if (buf.includes(0)) continue;
  violations.push(...scanText(buf.toString('utf8'), relative(process.cwd(), file)));
}
if (violations.length) {
  console.error('❌ 命名一致性检查失败（' + violations.length + ' 处）：');
  for (const v of violations) console.error('   ' + v.file + ':' + v.line + ' 发现 ' + JSON.stringify(v.token) + ' —— ' + v.reason);
  process.exit(1);
}
console.log('✅ 命名一致性检查通过（注释感知扫描 ' + files.length + ' 个文件；真实违规仍阻断）');
