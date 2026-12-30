// 校验规则：参数名/参数形状、返回结构字段、事件双向与 TS 监听名。
import { parseResultOk, rustShape, tsShape } from './ipc-contract-shapes.mjs';
import { compareShapes } from './ipc-contract-compare.mjs';

/** PRD §5.4 已定义、当前实现尚未 emit 的事件白名单（必须写明原因；一旦补齐 emit 或改 PRD 需同步清理）。 */
export const PRD_UNEMITTED_WHITELIST = {
  'kp://note/updated': { status: 'implemented-not-emitted', reason: 'note_write 等内部写入已实现但未 emit；前端当前靠命令返回与索引事件刷新（技术方案数据流图仍写 emit，待裁定补发或勘误）' },
  'kp://link/changed': { status: 'implemented-not-emitted', reason: '链接改写已实现但未 emit；前端靠改写返回值与 kp://index/completed 刷新（技术方案数据流图仍写 emit，待裁定补发或勘误）' },
  'kp://vault/changed': { status: 'implemented-not-emitted', reason: 'Vault 注册表读写已实现但未 emit；前端靠命令返回刷新列表（是否补发待裁定）' },
  'kp://update/available': { status: 'planned-m9', reason: '更新器尚未实现（M9 更新链路），当前无 emit 路径' },
  'kp://update/progress': { status: 'planned-m9', reason: '更新器尚未实现（M9 更新链路），当前无 emit 路径' },
};

function duplicates(keys) {
  const seen = new Set();
  const dup = new Set();
  for (const k of keys) { if (seen.has(k)) dup.add(k); seen.add(k); }
  return [...dup];
}

function checkStructArg(call, cmd, structs, errors) {
  const { paramKey, type, optional } = cmd.structArg;
  const item = structs.get(type);
  if (!item || item.kind !== 'struct') { errors.push(`参数校验失败 ${cmd.name}：找不到 Rust 入参结构 ${type}`); return; }
  const fields = new Map(item.fields.map((f) => [f.jsName, f]));
  const topKeys = call.props.map((p) => p.key);
  if (duplicates(topKeys).length) errors.push(`参数对象有重复键 ${cmd.name}：${duplicates(topKeys).join(', ')}`);
  for (const key of topKeys) {
    if (key === paramKey) continue;
    errors.push(`参数形状漂移 ${cmd.name}：Rust 期望 { ${paramKey}: {...} }，TS 多出顶层键 ${key}`);
  }
  const argProp = call.props.find((p) => p.key === paramKey);
  if (!argProp) {
    if (!optional) errors.push(`参数漂移 ${cmd.name}：缺少顶层键 ${paramKey}（Rust 结构 ${type} 的入参）；TS 实际传了 [${topKeys.join(', ') || '空'}]`);
    return;
  }
  if (argProp.valueKind !== 'object') { errors.push(`参数无法静态校验 ${cmd.name}：${paramKey} 不是对象字面量`); return; }
  const inner = argProp.props ?? [];
  const innerKeys = inner.map((p) => p.key);
  if (duplicates(innerKeys).length) errors.push(`参数对象有重复键 ${cmd.name}.${paramKey}：${duplicates(innerKeys).join(', ')}`);
  const innerSet = new Set(innerKeys);
  for (const key of innerKeys) {
    if (!fields.has(key)) errors.push(`参数名漂移 ${cmd.name}.${paramKey}.${key}：Rust 结构 ${type} 无此字段（可用：${[...fields.keys()].join(', ')}）`);
  }
  for (const f of item.fields) {
    if (!f.optional && !innerSet.has(f.jsName)) errors.push(`缺少必填参数 ${cmd.name}.${paramKey}.${f.jsName}（Rust ${type}.${f.rustName}）`);
  }
}

function checkFlatArgs(call, cmd, errors) {
  const expected = new Map(cmd.params.map((p) => [p.key, p]));
  const keys = call.props.map((p) => p.key);
  if (duplicates(keys).length) errors.push(`参数对象有重复键 ${cmd.name}：${duplicates(keys).join(', ')}`);
  const keySet = new Set(keys);
  if (keySet.has('args') && !expected.has('args')) {
    errors.push(`参数形状漂移 ${cmd.name}：Rust 参数是扁平键 [${[...expected.keys()].join(', ') || '无'}]，TS 却用 { args: ... } 包装`);
  }
  for (const key of keys) {
    if (key === 'args' && !expected.has('args')) continue;
    if (!expected.has(key)) errors.push(`参数名漂移 ${cmd.name}.${key}：Rust 命令参数为 [${[...expected.keys()].join(', ') || '无'}]`);
  }
  for (const p of cmd.params) {
    if (!p.optional && !keySet.has(p.key)) errors.push(`缺少必填参数 ${cmd.name}.${p.key}（Rust ${p.name}: ${p.type}）`);
  }
}

/** 校验一次 TS 调用的参数键（扁平参数 vs 单 Args 结构体）。 */
export function checkArgs(call, cmd, structs, errors) {
  if (call.argsState === 'dynamic') { errors.push(`参数无法静态校验 ${cmd.name}：第二个参数不是对象字面量`); return; }
  if (cmd.structArg) checkStructArg(call, cmd, structs, errors);
  else checkFlatArgs(call, cmd, errors);
}

function prefixErrors(errors, from, call) {
  for (let i = from; i < errors.length; i += 1) errors[i] = `[${call.file}:${call.line}] ${errors[i]}`;
}

/** 校验一次调用的返回形状（含 callVoid 的 () 对齐）。 */
export function checkReturn(call, cmd, structs, tsTypes, errors, warnings) {
  const okType = parseResultOk(cmd.returnType);
  const rs = rustShape(okType, structs);
  const fromErrors = errors.length;
  const fromWarnings = warnings.length;
  if (call.returnKind === 'void') {
    if (rs.kind !== 'primitive' || rs.name !== 'void') errors.push(`返回形状漂移 ${cmd.name}：Rust 返回 ${okType}，TS 用 callVoid 丢弃`);
    prefixErrors(errors, fromErrors, call);
    return;
  }
  if (rs.kind === 'primitive' && rs.name === 'void') { errors.push(`返回形状漂移 ${cmd.name}：Rust 返回 ()，TS 用 call<T> 取值`); prefixErrors(errors, fromErrors, call); return; }
  if (!call.typeArg) { errors.push(`返回形状无法校验 ${cmd.name}：TS 调用未写 call<T> 返回类型`); prefixErrors(errors, fromErrors, call); return; }
  const ctx = { structs, types: tsTypes };
  const ts = tsShape(call.typeArg, call.file, ctx);
  const visited = new Set();
  compareShapes(rs, ts, cmd.name, ctx, visited, { errors, warnings });
  prefixErrors(errors, fromErrors, call);
  prefixErrors(warnings, fromWarnings, call);
}

function setsDifference(a, b) {
  const sb = new Set(b);
  return [...new Set(a)].filter((x) => !sb.has(x));
}

/** 事件双向校验：Rust emit ⊆ PRD；未 emit 必须有白名单说明；TS emit 列表与 Rust 一致；TS 监听名必须在 emit ∪ PRD 内。 */
export function validateEvents({ rustEvents, prdEvents, tsListens, tsEmittedList, whitelist = PRD_UNEMITTED_WHITELIST }) {
  const errors = [];
  const warnings = [];
  const rust = [...new Set(rustEvents)].sort();
  const prd = [...new Set(prdEvents)].sort();
  if (prd.length === 0) errors.push('未能从 PRD §5.4 抽到任何事件名：事件表是否被改动或格式变了？');
  if (rust.length === 0) errors.push('未能从 Rust 源码抽到任何事件名：扫描范围或源码结构是否变了？');
  for (const e of setsDifference(rust, prd)) errors.push(`Rust 发出了 PRD §5.4 未定义的事件：${e}`);
  const notEmitted = setsDifference(prd, rust);
  for (const e of notEmitted) {
    const entry = whitelist[e];
    if (!entry || !entry.reason || !entry.status) errors.push(`PRD 事件尚未 emit 且未列入白名单说明：${e}`);
  }
  for (const [e, entry] of Object.entries(whitelist)) {
    if (!prd.includes(e)) errors.push(`白名单条目不是 PRD 事件：${e}`);
    else if (rust.includes(e)) errors.push(`白名单条目已实际 emit，应移除：${e}（${entry.status}）`);
  }
  if (!tsEmittedList || tsEmittedList.length === 0) { errors.push('TS 侧未找到 EMITTED_EVENT_NAMES 事件清单，无法校验'); }
  else {
    for (const e of setsDifference(tsEmittedList, rust)) errors.push(`TS EMITTED_EVENT_NAMES 多出 Rust 未 emit 的事件：${e}`);
    for (const e of setsDifference(rust, tsEmittedList)) errors.push(`TS EMITTED_EVENT_NAMES 漏掉 Rust 已 emit 的事件：${e}`);
  }
  const allowed = new Set([...rust, ...prd]);
  const listened = [...new Set((tsListens ?? []).map((l) => l.event))].sort();
  for (const l of tsListens ?? []) {
    if (!allowed.has(l.event)) errors.push(`[${l.file}:${l.line}] TS 监听了不存在/拼错的事件：${l.event}`);
    else if (!rust.includes(l.event)) warnings.push(`[${l.file}:${l.line}] TS 监听了 PRD 已定义但当前未 emit 的事件：${l.event}（运行时不会触发）`);
  }
  return { errors, warnings, stats: { rustEvents: rust.length, prdEvents: prd.length, notEmitted, listened: listened.length } };
}

/** 全量校验入口：模型由 verify 脚本从源码构建（也供 --self-test 用合成模型驱动）。 */
export function validateContract(model) {
  const { rustCommands, rustStructs, tsCalls, tsTypes } = model;
  const errors = [];
  const warnings = [];
  const cmdMap = new Map();
  for (const c of rustCommands) {
    if (cmdMap.has(c.name)) errors.push(`Rust 命令重复定义：${c.name}（${cmdMap.get(c.name).file} / ${c.file}）`);
    cmdMap.set(c.name, c);
  }
  const called = new Set();
  for (const call of tsCalls) {
    const cmd = cmdMap.get(call.command);
    if (!cmd) { errors.push(`[${call.file}:${call.line}] TS 侧调用了不存在的 Command：${call.command}`); continue; }
    called.add(call.command);
    checkArgs(call, cmd, rustStructs, errors);
    checkReturn(call, cmd, rustStructs, tsTypes, errors, warnings);
  }
  for (const c of rustCommands) if (!called.has(c.name)) warnings.push(`Rust 已实现但 TS 未封装的 Command（仅提示，不阻断）：${c.name}`);
  if (model.tsDirectInvokes?.length) {
    for (const d of model.tsDirectInvokes) errors.push(`[${d.file}:${d.line}] FE-04 违规：features/ 不得直接调用 invoke()，必须走 core/ipc 封装`);
  }
  const ev = validateEvents(model);
  errors.push(...ev.errors);
  warnings.push(...ev.warnings);
  return {
    errors, warnings,
    stats: { commands: rustCommands.length, calls: tsCalls.length, ...ev.stats },
  };
}
