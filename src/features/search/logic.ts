/**
 * 搜索域的**纯逻辑**（FR-SEARCH-01~11）：不碰 DOM、不碰 Pinia，因此可以直接单测。
 *
 * 单独成文件的两个理由：① CODE-11 的函数级上限是 80 SLOC，组件与 store 里塞不下这些分支；
 * ② 这里的判定（错误分类、防抖取消、选中项）正是最容易写错、也最该被测的部分。
 */

import { asKpError, hasWireCode, isSearchSyntaxError, isSearchTooBroadError } from '@core/ipc/errors';
import type { SearchResultItem, SearchSnippet } from '@core/ipc/searchCommands';

/** 输入防抖窗口（FR-SEARCH-08：防抖 200ms，且能取消上一次）。 */
export const SEARCH_DEBOUNCE_MS = 200;

/** 结果排序（FR-SEARCH-06：相关度默认；其余三种由后端排）。 */
export type SearchSort = 'relevance' | 'mtime' | 'name' | 'path';

export const SORT_OPTIONS: ReadonlyArray<{ value: SearchSort; label: string }> = [
  { value: 'relevance', label: '相关度' },
  { value: 'mtime', label: '修改时间' },
  { value: 'name', label: '文件名' },
  { value: 'path', label: '路径' },
];

/**
 * 错误呈现的**两种情形**。
 *
 * **主路径按错误码判定**（2026-10-15 裁定①落地后）：
 * - `E_SEARCH_TOO_BROAD` ⇒ `too-broad`：查询**语法没问题**，只是范围太大（如 `line:` 候选超限）。
 *   正文**原样透出后端文案** —— 里面有「当前 N 条、上限 300 条」这类**具体数字**，
 *   是用户判断"还要收窄多少"的唯一依据；
 * - `E_SEARCH_SYNTAX` ⇒ `syntax`：用户语法写错（未闭合引号等）⇒ 呈现为"语法提示"并附示例；
 * - 其余 ⇒ `other`。
 *
 * **兜底**（`TOO_BROAD_MARKERS`）：仅当响应**没有带 IPC 错误码**时才按 message 子串猜。
 * 为什么保留而不是删掉：老版本的响应、以及测试/第三方构造的裸 Error 都可能没码；
 * 没有兜底时这类输入会被显示成"搜索失败"，比"范围太大"更难懂。**它不再是主路径** ——
 * 带码的响应一律只看码（有用例专门钉住"旧码 + 含特征串的文案 ⇒ 仍判 syntax"）。
 */
export type SearchErrorKind = 'syntax' | 'too-broad' | 'other';

/**
 * "候选过多"文案的特征串 —— **兜底专用**（仅无码时启用）。
 * 文案出处：`src-tauri/src/commands/search.rs` 的 `too_many_line_candidates`。
 */
const TOO_BROAD_MARKERS = ['候选', '上限'];

export interface ClassifiedError {
  kind: SearchErrorKind;
  /** 面向用户的一行标题。 */
  title: string;
  /** 正文：语法错误给示例，范围太大原样透出后端文案（含具体数字）。 */
  message: string;
}

export function classifySearchError(err: unknown): ClassifiedError {
  const message = asKpError(err).message;
  // ① 主路径：专用码（范围太大）
  if (isSearchTooBroadError(err)) {
    return { kind: 'too-broad', title: '结果范围太大', message };
  }
  // ② 主路径：语法错误码
  if (isSearchSyntaxError(err)) {
    return {
      kind: 'syntax',
      title: '语法提示',
      message: `${message}（示例："完整短语" 用引号、tag:标签 限标签、path:目录/ 限路径）`,
    };
  }
  // ③ 兜底：**只有响应无码时**才按文案猜（见上方注释）
  if (!hasWireCode(err) && TOO_BROAD_MARKERS.some((m) => message.includes(m))) {
    return { kind: 'too-broad', title: '结果范围太大', message };
  }
  return { kind: 'other', title: '搜索失败', message };
}

/**
 * "只认最后一次请求"的守卫（FR-SEARCH-08 的"取消上一次"）。
 *
 * 为什么不是真的 abort：IPC 调用一旦发出就无法取消，能做的只有**丢弃过期响应**，
 * 从而避免"慢的旧响应盖掉快的新响应"。返回的 `isCurrent` 就是丢弃判据。
 */
export function createLatestGuard(): {
  next: () => number;
  isCurrent: (id: number) => boolean;
} {
  let latest = 0;
  return {
    next: () => {
      latest += 1;
      return latest;
    },
    isCurrent: (id: number) => id === latest,
  };
}

/** 键盘导航：把选中项移动 `delta` 格，**夹紧**在 [0, length-1]（不环绕，避免"到底又跳回顶部"）。 */
export function nextIndex(current: number, length: number, delta: number): number {
  if (length <= 0) return -1;
  const raw = (current < 0 ? (delta > 0 ? 0 : length - 1) : current + delta);
  return Math.min(Math.max(raw, 0), length - 1);
}

/** 结果里可展开的片段（第 1 条常显；展开后显示其余）。 */
export function visibleSnippets(item: SearchResultItem, expanded: boolean): SearchSnippet[] {
  return expanded ? item.snippets : item.snippets.slice(0, 1);
}

/** 命中次数文案（FR-SEARCH-05：同一笔记多处命中合并为一条并显示次数）。 */
export function hitCountLabel(item: SearchResultItem): string {
  return item.hitCount > 1 ? `${item.hitCount} 处命中` : '1 处命中';
}

/** 修改时间（本地时区；未知时给占位符而不是伪造时间）。 */
export function formatMtime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '时间未知';
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 命中片段的高亮切分（`highlightStart/End` 是相对 `highlightLine` 的**字符**偏移、左闭右开）。 */
export function splitHighlight(
  text: string,
  start: number,
  end: number,
): { before: string; hit: string; after: string } {
  const s = Math.min(Math.max(start, 0), text.length);
  const e = Math.min(Math.max(end, s), text.length);
  return { before: text.slice(0, s), hit: text.slice(s, e), after: text.slice(e) };
}

export interface AppliedFilterChip { key: string; label: string }

/** AC-SEARCH-02：从当前查询提取**已应用的过滤条件**（仅用于 UI 解释，不替代后端解析）。 */
export function appliedFilterChips(query: string): AppliedFilterChip[] {
  const out: AppliedFilterChip[] = [];
  const seen = new Set<string>();
  const push = (key: string, label: string): void => {
    const id = `${key}\u0000${label}`;
    if (!seen.has(id)) { seen.add(id); out.push({ key, label }); }
  };
  const filters = /(?:^|\s)((?:tag|path|file|line):(?:"[^"]*"|\([^)]*\)|\S+))/gi;
  for (const m of query.matchAll(filters)) push('filter', m[1] ?? '');
  const excludes = /(?:^|\s)-("[^"]*"|\S+)/g;
  for (const m of query.matchAll(excludes)) push('exclude', `排除「${(m[1] ?? '').replace(/^"|"$/g, '')}」`);
  return out;
}

/** 空结果时的建议（FR-SEARCH-11）。 */
export const EMPTY_HINTS: readonly string[] = [
  '换个更短的关键词，或用 "引号" 搜完整短语',
  '用 tag:标签 或 path:目录/ 先缩小范围',
  '用 -词 排除某个词，用大写 OR 连接候选（如 甲 OR 乙；默认全部词即 AND）',
];
