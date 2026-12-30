#!/usr/bin/env node
// 门禁 17：IPC 契约一致性（DEBT-21 收窄）——命令名 + 参数键/形状 + 返回结构字段 + 事件双向。
// 解析在 lib/ipc-contract-{rust,ts}.mjs，形状比对在 lib/ipc-contract-{shapes,compare}.mjs，
// 规则在 lib/ipc-contract-check.mjs，自检在 lib/ipc-contract-selftest.mjs；本文件只做 IO 与输出。
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import process from 'node:process';
import { parseRustCommands, parseRustStructs, stripInlineTests } from './lib/ipc-contract-rust.mjs';
import { analyzeTs, parsePrdEvents } from './lib/ipc-contract-ts.mjs';
import { indexTsTypes } from './lib/ipc-contract-shapes.mjs';
import { validateContract, PRD_UNEMITTED_WHITELIST } from './lib/ipc-contract-check.mjs';
import { runSelfTest } from './lib/ipc-contract-selftest.mjs';

const norm = (p) => p.split(sep).join('/');
function walk(dir, ext, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(norm(p));
  }
  return out;
}

function isProdRust(file) {
  return !file.endsWith('_tests.rs') && !/(^|\/)tests\//.test(file);
}

function buildRustModel() {
  const srcFiles = walk('src-tauri/src', '.rs').filter(isProdRust);
  const domainFiles = walk('crates/kp-domain/src', '.rs').filter(isProdRust);
  const rustCommands = [];
  const structLists = new Map();
  const events = new Set();
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    rustCommands.push(...parseRustCommands(text, file));
    for (const s of parseRustStructs(text, file)) {
      if (!structLists.has(s.name)) structLists.set(s.name, []);
      structLists.get(s.name).push(s);
    }
    for (const m of stripInlineTests(text).matchAll(/"(kp:\/\/[^"]+)"/g)) events.add(m[1]);
  }
  for (const file of domainFiles) {
    for (const s of parseRustStructs(readFileSync(file, 'utf8'), file)) {
      if (!structLists.has(s.name)) structLists.set(s.name, []);
      structLists.get(s.name).push(s);
    }
  }
  const rustStructs = new Map();
  for (const [name, list] of structLists) {
    list.sort((a, b) => Number(b.file.includes('/commands/')) - Number(a.file.includes('/commands/')));
    rustStructs.set(name, list[0]);
  }
  return { rustCommands, rustStructs, rustEvents: [...events] };
}

function vueDirectListen(file) {
  const text = readFileSync(file, 'utf8');
  const out = [];
  const re = /\b(?:listen|on)\s*(?:<[^>]*>)?\s*\(\s*['"](kp:\/\/[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text))) out.push({ event: m[1], file, line: text.slice(0, m.index).split('\n').length, via: 'vue' });
  return out;
}

function buildTsModel() {
  const allTs = walk('src', '.ts');
  const ipcDir = 'src/core/ipc/';
  const ipcFiles = allTs.filter((f) => f.startsWith(ipcDir) && !f.endsWith('client.ts'));
  const calls = [];
  const types = [];
  const listens = [];
  const directInvokes = [];
  const emittedList = [];
  for (const file of allTs) {
    const a = analyzeTs(readFileSync(file, 'utf8'), file);
    listens.push(...a.listens);
    if (file === 'src/core/ipc/client.ts') continue;
    directInvokes.push(...a.directInvokes);
    if (file.startsWith(ipcDir)) {
      calls.push(...a.calls);
      types.push(...a.types);
      emittedList.push(...a.emittedList);
    }
  }
  for (const file of walk('src', '.vue')) listens.push(...vueDirectListen(file));
  const uniqueListens = [...new Map(listens.map((l) => [`${l.file}:${l.line}:${l.event}`, l])).values()];
  return {
    ipcFiles: ipcFiles.map((f) => f.slice(ipcDir.length)),
    tsCalls: calls, tsTypes: indexTsTypes(types), tsListens: uniqueListens,
    tsEmittedList: emittedList, tsDirectInvokes: directInvokes,
  };
}

function buildRepoModel() {
  const rust = buildRustModel();
  const ts = buildTsModel();
  return {
    ...rust, ...ts,
    prdEvents: parsePrdEvents(readFileSync('docs/Knowl-Pad-PRD.md', 'utf8')),
    whitelist: PRD_UNEMITTED_WHITELIST,
  };
}

function printSuccess(model, result) {
  console.log(`Rust 命令 ${result.stats.commands} 个；TS 调用 ${result.stats.calls} 条（IPC 封装文件 ${model.ipcFiles.length} 个：${model.ipcFiles.join(', ')}）`);
  console.log('✅ 命令名 / 参数键与结构体字段 / 返回结构字段（递归）：已校验');
  console.log(`  Rust 事件 ${result.stats.rustEvents} 个；PRD 事件表 ${result.stats.prdEvents} 个；TS 监听 ${result.stats.listened} 个`);
  for (const e of result.stats.notEmitted) {
    const w = model.whitelist[e];
    console.log(`  ℹ️ PRD 已定义但尚未 emit（白名单 ${w.status}）：${e} — ${w.reason}`);
  }
  if (result.warnings.length) {
    console.log(`  ℹ️ 非阻断提示 ${result.warnings.length} 条（TS 可选性宽松/未封装等）：`);
    for (const w of result.warnings.slice(0, 8)) console.log('    · ' + w);
    if (result.warnings.length > 8) console.log(`    … 其余 ${result.warnings.length - 8} 条同属提示`);
  }
  console.log('✅ IPC 契约一致（命令名 + 参数 + 返回字段 + 事件双向）');
}

function main() {
  const model = buildRepoModel();
  const result = validateContract(model);
  if (result.errors.length) {
    for (const e of result.errors) console.error('❌ ' + e);
    console.error(`IPC 契约校验失败：${result.errors.length} 条错误`);
    process.exit(1);
  }
  printSuccess(model, result);
}

if (process.argv.includes('--self-test')) runSelfTest();
else main();
