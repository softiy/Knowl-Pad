// 形状比对：Rust 返回结构 ↔ TS 类型声明，按字段名递归（含嵌套结构与 untagged 联合）。
import { rustShape, expandTs, rustFields, rustVariants } from './ipc-contract-shapes.mjs';

function fieldMap(fields) {
  const map = new Map();
  for (const f of fields) map.set(f.name, f);
  return map;
}

function compareObjectFields(rustName, rFields, tsObj, path, ctx, visited, out) {
  const tsMap = fieldMap(tsObj.fields ?? []);
  const rMap = new Map(rFields.map((f) => [f.jsName, f]));
  for (const rf of rFields) {
    const tf = tsMap.get(rf.jsName);
    if (!tf) { out.errors.push(`返回字段漂移 ${path}.${rf.jsName}：Rust 结构 ${rustName} 有该字段，TS 类型 ${tsObj.name ?? '匿名对象'} 缺少`); continue; }
    if (!rf.optional && tf.optional) {
      out.warnings.push(`可选性宽松 ${path}.${rf.jsName}：Rust 始终返回该字段，TS 却标为可选`);
    }
    compareShapes(rustShape(rf.type, ctx.structs), tf.shape, `${path}.${rf.jsName}`, ctx, visited, out);
  }
  for (const tf of tsObj.fields ?? []) {
    if (!rMap.has(tf.name)) out.errors.push(`返回字段漂移 ${path}.${tf.name}：TS 类型 ${tsObj.name ?? '匿名对象'} 声明了该字段，Rust 结构 ${rustName} 没有`);
  }
}

function matchUnionIndex(rFields, tsMembers, ctx) {
  const rNames = new Set(rFields.map((f) => f.jsName));
  for (let i = 0; i < tsMembers.length; i += 1) {
    const t = expandTs(tsMembers[i], ctx);
    if (t.kind !== 'object') continue;
    const tNames = new Set(t.fields.map((f) => f.name));
    if (tNames.size === rNames.size && [...tNames].every((n) => rNames.has(n))) return i;
  }
  return -1;
}

function compareEnum(rustName, ts, path, ctx, visited, out) {
  const variants = rustVariants(rustName, ctx.structs) ?? [];
  const t = expandTs(ts, ctx);
  const tsMembers = t.kind === 'union' ? t.members : [t];
  const used = new Set();
  for (const v of variants) {
    const rShape = rustShape(v.type, ctx.structs);
    if (rShape.kind !== 'struct') { out.errors.push(`返回结构无法比对 ${path}：Rust 枚举 ${rustName} 的变体 ${v.name} 不是结构体`); continue; }
    const rFields = rustFields(rShape.name, ctx.structs) ?? [];
    const idx = matchUnionIndex(rFields, tsMembers, ctx);
    if (idx < 0) { out.errors.push(`返回字段漂移 ${path}：TS 联合类型缺少与 Rust ${rustName}::${v.name} 字段一致的成员`); continue; }
    used.add(idx);
    const tsObj = expandTs(tsMembers[idx], ctx);
    compareObjectFields(rShape.name, rFields, tsObj, path, ctx, visited, out);
  }
  tsMembers.forEach((_m, i) => {
    if (!used.has(i)) out.errors.push(`返回字段漂移 ${path}：TS 联合类型多出 Rust ${rustName} 未定义的成员`);
  });
}

/** 递归比对 Rust 与 TS 形状；返回 errors/warnings（累积到 out）。 */
export function compareShapes(rust, ts, path, ctx, visited, out) {
  const t = expandTs(ts, ctx);
  if (rust.kind === 'any' || t.kind === 'any') return;
  if (rust.kind === 'unknown') { out.errors.push(`无法解析 Rust 返回类型 ${path}：${rust.raw}`); return; }
  if (t.kind === 'unknown') { out.errors.push(`无法解析 TS 类型 ${path}：${t.raw}`); return; }
  if (rust.kind === 'enum') { compareEnum(rust.name, t, path, ctx, visited, out); return; }
  if (rust.kind === 'primitive' || t.kind === 'primitive') {
    if (rust.kind === 'primitive' && t.kind === 'primitive') {
      if (rust.name !== t.name) out.errors.push(`返回类型漂移 ${path}：Rust ${rust.raw ?? rust.name} ↔ TS ${t.name}`);
      return;
    }
    out.errors.push(`返回类型漂移 ${path}：Rust ${rust.raw ?? rust.kind} ↔ TS ${t.kind}`);
    return;
  }
  if (rust.kind === 'array' || t.kind === 'array') {
    if (rust.kind !== 'array' || t.kind !== 'array') { out.errors.push(`返回类型漂移 ${path}：Rust ${rust.raw ?? rust.kind} ↔ TS ${t.kind}`); return; }
    compareShapes(rust.element, t.element, `${path}[]`, ctx, visited, out);
    return;
  }
  const rFields = rustFields(rust.name, ctx.structs);
  if (!rFields) { out.errors.push(`无法解析 Rust 返回结构 ${path}：${rust.name}`); return; }
  if (t.kind !== 'object') { out.errors.push(`返回类型漂移 ${path}：Rust 结构 ${rust.name} ↔ TS ${t.kind}`); return; }
  const key = `${rust.name}>${t.name ?? 'inline'}`;
  if (visited.has(key)) return;
  visited.add(key);
  compareObjectFields(rust.name, rFields, t, path, ctx, visited, out);
}

