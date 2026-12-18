// FR-LAYOUT-05：打开标签页 / 激活标签的 Vault 级恢复（vault_state 的 ui.editorSession）。
// 失效路径：逐条 noteRead，失败由 editor.openNoteInNewTab 的 openError 可见，其他标签继续。
import { vaultStateGet, vaultStateSet } from '@core/ipc/commands';

export const EDITOR_SESSION_KEY = 'ui.editorSession';
export interface EditorSessionSnapshot {
  tabs: string[];
  active: string | null;
  /** 按 relPath 记录的 CodeMirror 滚动位置（px）；旧存储没有此字段时按 {} 处理。 */
  scroll: Record<string, number>;
}
export interface EditorSessionEditor {
  readonly buffers: readonly { relPath: string }[];
  readonly activeRelPath: string | null;
  readonly scrollTops?: Readonly<Record<string, number>>;
  openNoteInNewTab(relPath: string): Promise<void>;
  activate(relPath: string): void;
  setScrollTops(map: Record<string, number>): void;
}

const EMPTY: EditorSessionSnapshot = { tabs: [], active: null, scroll: {} };
export function emptyEditorSession(): EditorSessionSnapshot { return { tabs: [], active: null, scroll: {} }; }

/** 接收旧版本/坏数据：只保留非空、去重、上限 100 个 tab；active 必须仍存在。 */
export function parseEditorSession(raw: unknown): EditorSessionSnapshot {
  let value = raw;
  if (typeof value === 'string') { try { value = JSON.parse(value) as unknown; } catch { return { ...EMPTY }; } }
  if (typeof value !== 'object' || value === null) return { ...EMPTY };
  const obj = value as { tabs?: unknown; active?: unknown };
  const tabs = Array.isArray(obj.tabs)
    ? [...new Set(obj.tabs.filter((t): t is string => typeof t === 'string' && t.length > 0))].slice(0, 100)
    : [];
  const active = typeof obj.active === 'string' && tabs.includes(obj.active) ? obj.active : null;
  const rawScroll = (obj as { scroll?: unknown }).scroll;
  const scroll: Record<string, number> = {};
  if (typeof rawScroll === 'object' && rawScroll !== null) {
    for (const [key, value] of Object.entries(rawScroll as Record<string, unknown>)) {
      if (tabs.includes(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) scroll[key] = Math.round(value);
    }
  }
  return { tabs, active, scroll };
}

export function snapshotEditorSession(editor: EditorSessionEditor): EditorSessionSnapshot {
  const tabs = editor.buffers.map((b) => b.relPath);
  const scroll: Record<string, number> = {};
  for (const [relPath, top] of Object.entries(editor.scrollTops ?? {})) {
    if (tabs.includes(relPath) && Number.isFinite(top) && top >= 0) scroll[relPath] = Math.round(top);
  }
  return { tabs, active: editor.activeRelPath, scroll };
}

export async function loadEditorSession(): Promise<EditorSessionSnapshot> {
  try {
    const out = await vaultStateGet([EDITOR_SESSION_KEY]);
    return parseEditorSession(out.values[EDITOR_SESSION_KEY]);
  } catch (err) {
    console.warn('编辑会话读取失败，按无标签恢复', err instanceof Error ? err.message : String(err));
    return { ...EMPTY };
  }
}

export async function saveEditorSession(snapshot: EditorSessionSnapshot): Promise<void> {
  try { await vaultStateSet({ [EDITOR_SESSION_KEY]: snapshot }); }
  catch (err) { console.warn('编辑会话保存失败（不影响编辑）', err instanceof Error ? err.message : String(err)); }
}

/** 把标签逐个重新打开（noteRead）；active 仍存在才激活。失效路径静默跳过但保留 openError 可见。 */
export async function restoreEditorSession(
  editor: EditorSessionEditor,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const session = await loadEditorSession();
  if (!isCurrent()) return;
  for (const relPath of session.tabs) {
    if (!isCurrent()) return;
    await editor.openNoteInNewTab(relPath);
    if (!isCurrent()) return;
  }
  const active = session.active;
  if (active !== null && editor.buffers.some((b) => b.relPath === active)) editor.activate(active);
  else if (editor.buffers.length > 0) editor.activate(editor.buffers[editor.buffers.length - 1].relPath);
  editor.setScrollTops(session.scroll);
}
