// 形状比对：把 Rust 返回类型与 TS 类型声明归一成结构，再按字段名递归比对。
import ts from 'typescript';

const rustPrimitives = {
  String: 'string', '&str': 'string', '&\'static str': 'string', str: 'string', char: 'string',
  bool: 'boolean', i8: 'number', i16: 'number', i32: 'number', i64: 'number', u8: 'number', u16: 'number',
  u32: 'number', u64: 'number', usize: 'number', isize: 'number', f32: 'number', f64: 'number', u128: 'number', i128: 'number',
};

/** 取 Result 的 Ok 类型；非 Result 原样返回。 */
export function parseResultOk(type) {
  const t = type.trim();
  if (!/^Result\s*</.test(t)) return t;
  const inner = t.slice(t.indexOf('<') + 1, t.lastIndexOf('>'));
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    if ('<([{'.includes(inner[i])) depth += 1;
    else if ('>)]}'.includes(inner[i])) depth -= 1;
    else if (inner[i] === ',' && depth === 0) return inner.slice(0, i).trim();
  }
  return inner.trim();
}

function stripOuter(type, wrapper) {
  const t = type.trim();
  const m = new RegExp('^' + wrapper + '\\s*<').exec(t);
  if (!m) return null;
  const open = t.indexOf('<');
  let depth = 0;
  for (let i = open; i < t.length; i += 1) {
    if (t[i] === '<') depth += 1;
    else if (t[i] === '>') { depth -= 1; if (depth === 0) return t.slice(open + 1, i).trim(); }
  }
  return null;
}

/** Rust 类型字符串 → 结构形状（structRef/enumRef 延迟展开，避免递归类型死循环）。 */
export function rustShape(type, structs) {
  let t = type.trim();
  if (t.startsWith('&')) t = t.slice(1).trim();
  const opt = stripOuter(t, 'Option');
  if (opt !== null) return rustShape(opt, structs);
  const vec = stripOuter(t, 'Vec');
  if (vec !== null) return { kind: 'array', element: rustShape(vec, structs), raw: t };
  const result = stripOuter(t, 'Result');
  if (result !== null) return rustShape(parseResultOk(t), structs);
  if (t === '()' || t === '') return { kind: 'primitive', name: 'void', raw: t };
  if (rustPrimitives[t]) return { kind: 'primitive', name: rustPrimitives[t], raw: t };
  if (/^(?:std::sync::Arc|Arc)\s*</.test(t) || /^(?:BTreeMap|HashMap|serde_json::Value|Value)\b/.test(t)) return { kind: 'any', raw: t };
  const name = /^(?:crate::)?(?:[a-z_][a-z0-9_]*::)*([A-Za-z_][A-Za-z0-9_]*)/.exec(t)?.[1] ?? null;
  if (!name) return { kind: 'unknown', raw: t };
  const item = structs.get(name);
  if (!item) return { kind: 'unknown', raw: t, name };
  return item.kind === 'enum' ? { kind: 'enum', name, raw: t } : { kind: 'struct', name, raw: t };
}

function tsPropName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return name.getText();
}

function tsMembersToFields(members, file, ctx) {
  const fields = [];
  for (const m of members) {
    if (!ts.isPropertySignature(m) || !m.type) continue;
    fields.push({ name: tsPropName(m.name), optional: Boolean(m.questionToken), shape: tsShape(m.type, file, ctx) });
  }
  return fields;
}

export function lookupTsDecl(name, file, ctx) {
  const list = ctx.types.get(name);
  if (!list || list.length === 0) return null;
  const local = list.find((d) => d.file === file);
  if (local) return local;
  return list.length === 1 ? list[0] : list[0];
}

function tsIndexedAccess(node, file, ctx) {
  if (!ts.isTypeReferenceNode(node.objectType) || !ts.isLiteralTypeNode(node.indexType)) return { kind: 'any' };
  const idx = node.indexType.literal;
  if (!ts.isStringLiteral(idx)) return { kind: 'any' };
  const decl = lookupTsDecl(node.objectType.typeName.getText(), file, ctx);
  if (decl && decl.kind === 'interface') {
    const prop = decl.node.members.find((m) => ts.isPropertySignature(m) && tsPropName(m.name) === idx.text && m.type);
    if (prop?.type) return tsShape(prop.type, decl.file, ctx);
  }
  return { kind: 'any' };
}

function tsUnion(node, file, ctx) {
  const members = node.types.filter((t) => !(ts.isLiteralTypeNode(t) && (t.literal.kind === ts.SyntaxKind.NullKeyword || t.literal.kind === ts.SyntaxKind.UndefinedKeyword)));
  if (members.length === 0) return { kind: 'primitive', name: 'void' };
  const shapes = members.map((m) => tsShape(m, file, ctx));
  if (shapes.length === 1) return shapes[0];
  const literalPrim = (s) => s.kind === 'primitive' || s.kind === 'literal';
  if (shapes.every(literalPrim)) {
    const names = new Set(shapes.map((s) => s.name));
    return names.size === 1 ? { kind: 'primitive', name: [...names][0] } : { kind: 'any' };
  }
  if (shapes.every((s) => s.kind === 'typeRef' || s.kind === 'object' || s.kind === 'union')) return { kind: 'union', members: shapes };
  return { kind: 'any' };
}

function tsLiteral(node) {
  if (ts.isStringLiteral(node.literal)) return { kind: 'primitive', name: 'string' };
  if (ts.isNumericLiteral(node.literal)) return { kind: 'primitive', name: 'number' };
  if (node.literal.kind === ts.SyntaxKind.TrueKeyword || node.literal.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'primitive', name: 'boolean' };
  if (node.literal.kind === ts.SyntaxKind.NullKeyword || node.literal.kind === ts.SyntaxKind.UndefinedKeyword) return { kind: 'primitive', name: 'void' };
  return { kind: 'any' };
}

/** TS 类型节点 → 结构形状（命名类型保留为 typeRef，比较时再解析）。 */
export function tsShape(node, file, ctx) {
  if (!node) return { kind: 'any' };
  if (ts.isParenthesizedTypeNode(node)) return tsShape(node.type, file, ctx);
  if (ts.isArrayTypeNode(node)) return { kind: 'array', element: tsShape(node.elementType, file, ctx) };
  if (ts.isTypeLiteralNode(node)) return { kind: 'object', name: null, fields: tsMembersToFields(node.members, file, ctx) };
  if (ts.isUnionTypeNode(node)) return tsUnion(node, file, ctx);
  if (ts.isIndexedAccessTypeNode(node)) return tsIndexedAccess(node, file, ctx);
  if (ts.isLiteralTypeNode(node)) return tsLiteral(node);
  if (ts.isTypeReferenceNode(node)) return tsTypeRef(node, file, ctx);
  return tsKeyword(node);
}

function tsKeyword(node) {
  switch (node.kind) {
    case ts.SyntaxKind.StringKeyword: return { kind: 'primitive', name: 'string' };
    case ts.SyntaxKind.NumberKeyword: return { kind: 'primitive', name: 'number' };
    case ts.SyntaxKind.BooleanKeyword: return { kind: 'primitive', name: 'boolean' };
    case ts.SyntaxKind.VoidKeyword: case ts.SyntaxKind.UndefinedKeyword: case ts.SyntaxKind.NullKeyword: return { kind: 'primitive', name: 'void' };
    case ts.SyntaxKind.AnyKeyword: case ts.SyntaxKind.UnknownKeyword: return { kind: 'any' };
    default: return { kind: 'unknown', raw: node.getText() };
  }
}

function tsTypeRef(node, file, ctx) {
  const name = node.typeName.getText();
  const args = node.typeArguments ?? [];
  if (['Array', 'ReadonlyArray'].includes(name) && args[0]) return { kind: 'array', element: tsShape(args[0], file, ctx) };
  if (['Record', 'Readonly', 'Partial', 'Required'].includes(name)) return { kind: 'any' };
  if (name === 'Promise' && args[0]) return tsShape(args[0], file, ctx);
  return { kind: 'typeRef', name, file };
}

/** 展开命名 TS 类型：interface → object；type alias → 其类型形状。 */
export function expandTs(shape, ctx, depth = 0) {
  if (!shape || shape.kind !== 'typeRef') return shape;
  if (depth > 12) return { kind: 'any' };
  const decl = lookupTsDecl(shape.name, shape.file, ctx);
  if (!decl) return { kind: 'unknown', raw: shape.name, ts: true };
  if (decl.kind === 'interface') return { kind: 'object', name: shape.name, fields: tsMembersToFields(decl.node.members, decl.file, ctx) };
  return expandTs(tsShape(decl.node.type, decl.file, ctx), ctx, depth + 1);
}

export function rustFields(name, structs) {
  const item = structs.get(name);
  if (!item || item.kind !== 'struct') return null;
  return item.fields;
}

export function rustVariants(name, structs) {
  const item = structs.get(name);
  return item && item.kind === 'enum' ? item.variants : null;
}

/** 供校验器/自检构造 TS 类型索引：name → [{kind, node, file}]。 */
export function indexTsTypes(decls) {
  const map = new Map();
  for (const d of decls) {
    if (!map.has(d.name)) map.set(d.name, []);
    map.get(d.name).push(d);
  }
  return map;
}
