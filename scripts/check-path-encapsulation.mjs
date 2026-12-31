#!/usr/bin/env node
// 门禁 16：路径封装检查（SEC-02 / PRD R-01、R-09）。
//
// 2026-12-18 M6 批次 0（DEBT-39）：从「rg 裸文本匹配」改为 TypeScript AST 扫描。
// 只有**运行时字符串字面量 / 模板静态片段**才参与违规判断，注释和字符串里的说明文字
// 不再误报；同时构造的真阳性（真实路径拼接、直接 invoke 等）仍必须报红。
// 旧 shell 脚本中的 ripgrep 粗筛会把 JSDoc 中的 `../logic/x` 判违规，或在删掉说明后放过
// 真正的运行时拼接——这里按代码语义做，不再靠白名单/排除注释来降级。
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const SCAN_ROOT = 'src';
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue']);
// DEBT-21：此前整目录排除 src/core/ipc/**，其中的运行时路径拼接/绝对路径/plugin-fs 一并失明。
// 现在 IPC 目录也纳入 AST 扫描；只有 FE-04 指定的唯一 invoke 出口 client.ts 放行 invoke。
const INVOKE_ALLOWLIST = new Set(['src/core/ipc/client.ts']);
const ensureSlash = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const isInvokeAllowed = (filename) => INVOKE_ALLOWLIST.has(ensureSlash(filename));

/** 排除类型声明；IPC 封装目录同样扫描（invoke 仅在 client.ts 放行）；对 .vue 只分析 script 块。 */
function shouldScan(rel) {
  const p = ensureSlash(rel);
  if (p.endsWith('.d.ts')) return false;
  return EXTS.has(extname(p));
}

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (ent.isFile() && shouldScan(relative('.', p))) out.push(p);
  }
  return out;
}

/** .vue 的内容用等长空格盖住模板/样式，保留原有换行与偏移供行列号使用。 */
function scriptOnly(source) {
  // 用 UTF-16 索引保持与 TS 的 getLineAndCharacterOfPosition 一致；不能用 [...source] 的下标。
  const masked = source.replace(/[^\r\n]/g, ' ').split('');
  for (const m of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const start = m.index + m[0].indexOf('>') + 1;
    const body = m[1];
    for (let i = 0; i < body.length; i += 1) masked[start + i] = body[i];
  }
  return masked.join('');
}

function isModuleSpecifier(node) {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node) return true;
  if (ts.isExternalModuleReference(p) && p.expression === node) return true;
  if (ts.isLiteralTypeNode(p) && ts.isImportTypeNode(p.parent)) return true;
  if (ts.isCallExpression(p) && p.arguments[0] === node) {
    if (p.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(p.expression) && p.expression.text === 'require') return true;
  }
  return false;
}

function textOfLiteral(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  switch (node.kind) {
    case ts.SyntaxKind.TemplateHead:
    case ts.SyntaxKind.TemplateMiddle:
    case ts.SyntaxKind.TemplateTail:
      return node.text;
    default:
      return null;
  }
}

/** 对一段源码做 AST 扫描，返回 {line,col,kind,reason}。供主流程和 --self-test 共用。 */
function scanSource(source, filename, vue = false) {
  const parsedText = vue ? scriptOnly(source) : source;
  const kind = filename.endsWith('.tsx') || filename.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filename, parsedText, ts.ScriptTarget.Latest, true, kind);
  const out = [];
  const push = (node, category, reason) => {
    const at = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    out.push({ line: at.line + 1, col: at.character + 1, category, reason });
  };
  const visit = (node) => {
    const text = textOfLiteral(node);
    if (text !== null) {
      if (/^[A-Za-z]:[\\/]/.test(text) || /^\/(?:Users|home|root)\//.test(text)) {
        push(node, 'absolute', '前端出现绝对路径字面量（应由 Rust 侧解析）');
      }
      if (text.includes('@tauri-apps/plugin-fs')) {
        push(node, 'fs-plugin', '禁止引入 tauri-plugin-fs，文件操作必须走自定义 Command');
      }
      if (/\.\.[\\/]/.test(text) && !isModuleSpecifier(node)) {
        push(node, 'traversal', '前端出现运行时路径回溯（路径穿越风险，SEC-02）');
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'invoke' && !isInvokeAllowed(filename)) {
      push(node, 'invoke', '禁止在 src/core/ipc/client.ts 之外直接调用 invoke()（FE-04 唯一出口）');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function selfTest() {
  const cases = [
    // [名称, 源文件路径, 源码, 是否必须报]
    ['注释里的相对路径不报', 'src/features/x.ts', "// 判定在 '../logic/linkRouting.ts' 的纯函数里\nconst ok = 1;", false],
    ['带 ../ 的模块 import 不报', 'src/features/x.ts', "import { x } from '../lib/x';\nexport { x } from '../lib/y';", false],
    ['真实相对路径拼接必须报', 'src/features/x.ts', "const p = base + '../x';\n", true],
    ['模板中的相对路径必须报', 'src/features/x.ts', "const p = `${base}../x`;\n", true],
    ['Windows 绝对路径必须报', 'src/features/x.ts', "const p = 'C:/Windows/x.md';\n", true],
    ['Unix 绝对路径必须报', 'src/features/x.ts', "const p = '/Users/a/docs/x.md';\n", true],
    ['plugin-fs 导入必须报', 'src/features/x.ts', "import fs from '@tauri-apps/plugin-fs';\n", true],
    ['注释中的 invoke 不报', 'src/features/x.ts', "// invoke('nope')\nconst ok = 1;\n", false],
    ['真实 invoke 必须报', 'src/features/x.ts', "invoke<Result>('x');\n", true],
    ['唯一出口 client.ts 的 invoke 不报', 'src/core/ipc/client.ts', "import { invoke } from '@tauri-apps/api/core';\ninvoke('x');\n", false],
    ['IPC 其他封装文件里的 invoke 必须报', 'src/core/ipc/commands.ts', "invoke('x');\n", true],
    ['client.ts 的运行时路径拼接仍必须报', 'src/core/ipc/client.ts', "const p = base + '../x';\n", true],
    ['普通 URL 字符串不报', 'src/features/x.ts', "const u = 'https://example.com/a';\n", false],
    ['Vue script 的注释不报', 'src/features/X.vue', "<template><div /></template>\n<script setup lang=\"ts\">\n// '../../x'\nconst ok = 1;\n</script>\n", false],
  ];
  const scopeCases = [
    ['src/core/ipc/commands.ts 必须纳入扫描', 'src/core/ipc/commands.ts', true],
    ['src/core/ipc/client.ts 必须纳入扫描', 'src/core/ipc/client.ts', true],
    ['类型声明仍不扫描', 'src/env.d.ts', false],
  ];
  let pass = 0;
  for (const [name, file, source, want] of cases) {
    const got = scanSource(source, file, file.endsWith('.vue')).length > 0;
    if (got === want) pass += 1;
    else console.error('❌ 自检失败：' + name + '，期望 ' + want + '，实得 ' + got);
  }
  for (const [name, file, want] of scopeCases) {
    const got = shouldScan(file);
    if (got === want) pass += 1;
    else console.error('❌ 自检失败：' + name + '，期望 ' + want + '，实得 ' + got);
  }
  const total = cases.length + scopeCases.length;
  console.log('self-test ' + pass + '/' + total + ' 通过');
  return pass === total;
}

if (process.argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);

const files = readdirSync('.', { withFileTypes: true }).some((e) => e.name === SCAN_ROOT) ? walk(SCAN_ROOT) : [];
if (files.length === 0) {
  console.error('❌ 未扫描到任何 src 文件——门禁不可判定（可能 cwd 不对）');
  process.exit(2);
}
let violations = 0;
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const isVue = file.endsWith('.vue');
  const hits = scanSource(src, file, isVue);
  for (const h of hits) {
    violations += 1;
    console.log(`❌ 路径封装违规 [${h.category}] ${file}:${h.line}:${h.col} ${h.reason}`);
  }
}
if (violations > 0) {
  console.error('');
  console.error('路径封装检查失败，共 ' + violations + ' 处。详见技术方案 §6.2 与 §7.3。');
  process.exit(1);
}
console.log('✅ 路径封装检查通过（AST 扫描 ' + files.length + ' 个前端源码文件，含 src/core/ipc；invoke 仅放行 client.ts）');
