// FR-LAYOUT-03：当前笔记上下文（标签 / frontmatter 只读属性）的纯解析；数据源 = 当前编辑缓冲区内容。
// 标签正文部分直接复用 markdown-it 的 kp_tag token（与渲染/索引同一规则），不在这里手写第二套语法。
import { extractBodyTags } from '@core/markdown/renderer';

export interface NoteProperty { key: string; value: string }
export interface NoteContextData { tags: string[]; properties: NoteProperty[] }

function unquote(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/** 只读 frontmatter：顶层 `key: value` 与 `- item` / `[a, b]` 列表；无 frontmatter 时返回空。 */
export function parseFrontmatter(text: string): NoteContextData {
  const empty: NoteContextData = { tags: [], properties: [] };
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return empty;
  const props: NoteProperty[] = [];
  let current: { key: string; value: string } | null = null;
  const flush = (): void => { if (current) props.push(current); current = null; };
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && current) { const v = unquote(item[1] ?? ''); current.value = current.value ? `${current.value}, ${v}` : v; continue; }
    if (/^\s/.test(line) && current) { current.value = `${current.value} ${line.trim()}`.trim(); continue; }
    const kv = /^([^:#][^:]*):\s*(.*)$/.exec(line);
    if (!kv) { flush(); continue; }
    flush();
    const key = (kv[1] ?? '').trim();
    let value = (kv[2] ?? '').trim();
    if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1).split(',').map(unquote).filter(Boolean).join(', ');
    else value = unquote(value);
    current = { key, value };
  }
  flush();
  const tagProp = props.find((p) => p.key.toLowerCase() === 'tags' || p.key.toLowerCase() === 'tag');
  const tags = (tagProp?.value ?? '').split(',').map((s) => s.trim().replace(/^#/, '')).filter(Boolean);
  return { tags, properties: props };
}

/** 当前笔记的标签：frontmatter tags + 正文 kp_tag（经真实 markdown-it 解析，代码块/行内代码自然不误收）。 */
export function noteContextOf(text: string): NoteContextData {
  const fm = parseFrontmatter(text);
  const tags = [...fm.tags]; const seen = new Set(tags.map((t) => t.toLowerCase()));
  for (const tag of extractBodyTags(text)) { const k = tag.toLowerCase(); if (!seen.has(k)) { seen.add(k); tags.push(tag); } }
  return { tags, properties: fm.properties };
}
