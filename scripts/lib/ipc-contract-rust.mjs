// 门禁 17 的 Rust 解析：命令签名、serde 结构体与事件字面量（只做语法级静态抽取）。

const primitiveRust = new Set(['String', '&str', 'bool', 'i8', 'i16', 'i32', 'i64', 'u8', 'u16', 'u32', 'u64', 'usize', 'isize', 'f32', 'f64', 'u128', 'i128']);

/** 去掉 Rust 行/块注释（保留字符串字面量），避免注释里的逗号、花括号、属性字样干扰切分。 */
export function stripRustComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') j += 2;
        else if (text[j] === '"') { j += 1; break; }
        else j += 1;
      }
      out += text.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** 从测试属性起截断：测试模块里的示例结构体/命令不应进入生产契约。 */
export function stripInlineTests(text) {
  const m = /#\[cfg\(test\)\]/.exec(text);
  return m ? text.slice(0, m.index) : text;
}

/** snake_case → camelCase（Tauri 默认把命令参数名转成 camelCase；serde rename_all 同理）。 */
export function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_m, ch) => ch.toUpperCase());
}

/** 按顶层分隔符切分（忽略 <> () [] {} 内部与字符串内部）。 */
export function splitTopLevel(text, sep = ',') {
  const parts = [];
  let depth = 0;
  let cur = '';
  let inStr = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      cur += c;
      if (c === '\\') { cur += text[i + 1] ?? ''; i += 1; }
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ('<([{'.includes(c)) depth += 1;
    else if ('>)]}'.includes(c)) depth -= 1;
    if (c === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

function matchingIndex(text, openIdx, open, close) {
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth += 1;
    else if (c === close) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function parseSerdeAttrs(attrList) {
  const info = { renameAll: null, fieldRename: null, optional: false, skip: false, untagged: false, flatten: false };
  for (const raw of attrList) {
    if (!raw.startsWith('serde(')) continue;
    const m = /rename_all\s*=\s*"([^"]+)"/.exec(raw);
    if (m) info.renameAll = m[1];
    const fr = /(?:^|[, (])rename\s*=\s*"([^"]+)"/.exec(raw);
    if (fr) info.fieldRename = fr[1];
    if (/\bdefault\b/.test(raw)) info.optional = true;
    if (/\bskip\b|\bskip_serializing\b|\bskip_deserializing\b/.test(raw)) info.skip = true;
    if (/\buntagged\b/.test(raw)) info.untagged = true;
    if (/\bflatten\b/.test(raw)) info.flatten = true;
  }
  return info;
}

function applyRename(rustName, renameAll, fieldRename) {
  if (fieldRename) return fieldRename;
  if (renameAll === 'camelCase') return snakeToCamel(rustName);
  return rustName;
}

function parseStructFields(body) {
  const fields = [];
  for (const piece of splitTopLevel(body, ',')) {
    const attrs = [...piece.matchAll(/#\[([\s\S]*?)\]/g)].map((m) => m[1].trim());
    const clean = piece.replace(/#\[[\s\S]*?\]/g, '').trim();
    if (!clean) continue;
    const m = /^(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(clean);
    if (!m) continue;
    fields.push({ rustName: m[1], type: m[2].trim(), attrs: parseSerdeAttrs(attrs) });
  }
  return fields;
}

/** 抽取一个 Rust 源文件里的公开结构体/枚举（仅带 pub 的项；测试尾部已截断）。 */
export function parseRustStructs(source, file = '<inline>') {
  const text = stripRustComments(stripInlineTests(source));
  const out = [];
  const re = /pub(?:\([^)]*\))?\s+(struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*<[^>]*>)?\s*\{/g;
  let m;
  while ((m = re.exec(text))) {
    const kind = m[1];
    const name = m[2];
    const openIdx = text.indexOf('{', m.index + m[0].length - 1);
    const closeIdx = matchingIndex(text, openIdx, '{', '}');
    if (closeIdx < 0) continue;
    const prevEnd = Math.max(text.lastIndexOf('}', m.index - 1), text.lastIndexOf(';', m.index - 1), 0);
    const prefix = text.slice(prevEnd + 1, m.index);
    const structAttrs = parseSerdeAttrs([...prefix.matchAll(/#\[([\s\S]*?)\]/g)].map((a) => a[1].trim()));
    const body = text.slice(openIdx + 1, closeIdx);
    const item = { name, kind, file, renameAll: structAttrs.renameAll, untagged: structAttrs.untagged, fields: [], variants: [] };
    if (kind === 'struct') {
      item.fields = parseStructFields(body).map((f) => ({
        rustName: f.rustName,
        jsName: applyRename(f.rustName, structAttrs.renameAll, f.attrs.fieldRename),
        type: f.type,
        optional: f.attrs.optional || /^Option\s*</.test(f.type.trim()),
        skip: f.attrs.skip,
        flatten: f.attrs.flatten,
      })).filter((f) => !f.skip);
    } else {
      for (const piece of splitTopLevel(body, ',')) {
        const clean = piece.replace(/#\[[\s\S]*?\]/g, '').trim();
        const vm = /^([A-Z][A-Za-z0-9_]*)\s*(?:\(([\s\S]*)\))?$/.exec(clean);
        if (vm) item.variants.push({ name: vm[1], type: (vm[2] ?? '').trim() });
      }
    }
    out.push(item);
  }
  return out;
}

function isInjectedType(type) {
  const t = type.trim();
  return /^(?:tauri::)?State\s*</.test(t) || /^(?:tauri::)?AppHandle\b/.test(t) || /^(?:tauri::)?WebviewWindow\b/.test(t);
}

function baseTypeName(type) {
  const t = type.trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(t);
  return m ? m[1] : t;
}

function parseCommandParams(paramText, renameAll) {
  const params = [];
  for (const piece of splitTopLevel(paramText, ',')) {
    const clean = piece.replace(/#\[[\s\S]*?\]/g, '').trim();
    if (!clean) continue;
    const m = /^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/.exec(clean);
    if (!m) continue;
    if (isInjectedType(m[2])) continue;
    const type = m[2].trim();
    const key = renameAll === 'snake_case' ? m[1] : snakeToCamel(m[1]);
    params.push({ name: m[1], key, type, optional: /^Option\s*</.test(type) });
  }
  return params;
}

/** 抽取 `#[tauri::command]` 命令的入参形状与返回类型。 */
export function parseRustCommands(source, file = '<inline>') {
  const text = stripRustComments(stripInlineTests(source));
  const out = [];
  const re = /#\[tauri::command(?:\s*\(([^)]*)\))?\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const renameAll = /rename_all\s*=\s*"([^"]+)"/.exec(m[1] ?? '')?.[1] ?? null;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = matchingIndex(text, openIdx, '(', ')');
    if (closeIdx < 0) continue;
    const paramText = text.slice(openIdx + 1, closeIdx);
    const after = text.slice(closeIdx + 1);
    const arrow = /^\s*->\s*([\s\S]*?)\s*\{/.exec(after);
    const returnType = arrow ? arrow[1].trim() : '()';
    const params = parseCommandParams(paramText, renameAll);
    const structArg = params.length === 1 && !primitiveRust.has(baseTypeName(params[0].type)) && !/^(?:Option|Vec|Result)\s*</.test(params[0].type.trim())
      ? { paramKey: params[0].key, type: baseTypeName(params[0].type), optional: params[0].optional }
      : null;
    out.push({ name: m[2], file, params, structArg, returnType });
  }
  return out;
}
