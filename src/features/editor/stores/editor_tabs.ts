import type { Ref } from 'vue';
import type { EditorBuffer } from './editor';
import type { createEditorScrollMemory } from './editorScrollMemory';

/** 「基线未知」哨兵（原 editor.ts 定义；重命名后 mtime 变化时用，绝不能发给 Rust）。 */
export const MTIME_UNKNOWN = -1;

export interface EditorTabsContext {
  buffers: Ref<EditorBuffer[]>;
  activeRelPath: Ref<string | null>;
  scroll: ReturnType<typeof createEditorScrollMemory>;
  cancelAutosave: (relPath: string) => void;
  isDirty: (relPath: string) => boolean;
}

// DEBT-36：标签生命周期/重命名/批量关闭从 editor.ts 拆出，状态与行为不变。
export function createEditorTabs(ctx: EditorTabsContext) {
  const { buffers, activeRelPath, scroll, cancelAutosave, isDirty } = ctx;
  function find(relPath: string): EditorBuffer | undefined {
    return buffers.value.find((b) => b.relPath === relPath);
  }
  function activate(relPath: string): void {
    if (find(relPath)) activeRelPath.value = relPath;
  }

  /** 关闭标签（脏内容由调用方先确认；这里只负责清定时器与移除）。 */
  function closeNote(relPath: string): void {
    cancelAutosave(relPath); scroll.forgetScroll(relPath);
    buffers.value = buffers.value.filter((b) => b.relPath !== relPath);
    if (activeRelPath.value === relPath) {
      activeRelPath.value = buffers.value.at(-1)?.relPath ?? null;
    }
  }

  /** 编辑器跟随重命名（FR-FILE-28 / AC-FILE-05）：不丢未保存内容、不报「文件不存在」。 */
  function followRename(oldRelPath: string, newRelPath: string): void {
    const buffer = find(oldRelPath);
    if (!buffer) return;
    cancelAutosave(oldRelPath);
    buffer.relPath = newRelPath; scroll.moveScroll(oldRelPath, newRelPath);
    // 重命名后磁盘 mtime 变化，基线置空由下次保存刷新（内容与 dirty 状态保持不变）
    buffer.mtimeMs = MTIME_UNKNOWN;
    if (activeRelPath.value === oldRelPath) activeRelPath.value = newRelPath;
  }

  /**
   * **目录重命名时跟随子树**（M1/M2 复核 major：此前只有精确匹配的 `followRename`，
   * 打开中的 `dir/a.md` 仍指向旧路径，之后的自动保存会以不存在的路径写盘 → 报「文件不存在」，
   * FR-FILE-28 明文禁止）。与 `closeUnder` 对称：按前缀改写所有受影响的标签。
   *
   * 返回改写的标签数（调用方可据此提示）。
   */
  function followRenameUnder(oldRelPath: string, newRelPath: string): number {
    const prefix = oldRelPath + '/';
    let changed = 0;
    for (const buffer of buffers.value) {
      if (buffer.relPath === oldRelPath) {
        cancelAutosave(buffer.relPath);
        buffer.relPath = newRelPath; scroll.moveScroll(oldRelPath, newRelPath);
        buffer.mtimeMs = MTIME_UNKNOWN;
        if (activeRelPath.value === oldRelPath) activeRelPath.value = newRelPath;
        changed += 1;
      } else if (buffer.relPath.startsWith(prefix)) {
        const rest = buffer.relPath.slice(prefix.length);
        const next = `${newRelPath}/${rest}`;
        cancelAutosave(buffer.relPath); scroll.moveScroll(buffer.relPath, next);
        if (activeRelPath.value === buffer.relPath) activeRelPath.value = next;
        buffer.relPath = next;
        buffer.mtimeMs = MTIME_UNKNOWN;
        changed += 1;
      }
    }
    return changed;
  }

  /** 关闭某个路径及其**子树**下的全部标签（删除文件夹时用，M1/M2 复核）。 */
  function closeUnder(relPath: string): number {
    const prefix = relPath + '/';
    const targets = buffers.value
      .filter((b) => b.relPath === relPath || b.relPath.startsWith(prefix))
      .map((b) => b.relPath);
    for (const p of targets) closeNote(p);
    return targets.length;
  }

  /** 标签重排（FR-EDITOR-35 的拖拽排序）：越界索引忽略，不做部分移动。 */
  function reorderTab(fromIndex: number, toIndex: number): void {
    const list = [...buffers.value];
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return;
    const [moved] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, moved);
    buffers.value = list;
  }

  /** 关闭其他标签（FR-EDITOR-35）；未保存内容由调用方先确认。 */
  function closeOthers(relPath: string): void {
    if (!find(relPath)) return;
    for (const buffer of buffers.value) {
      if (buffer.relPath !== relPath) cancelAutosave(buffer.relPath);
    }
    buffers.value = buffers.value.filter((b) => b.relPath === relPath);
    activeRelPath.value = relPath;
  }

  /** 关闭右侧标签（FR-EDITOR-35）；未保存内容由调用方先确认。 */
  function closeToTheRight(relPath: string): void {
    const index = buffers.value.findIndex((b) => b.relPath === relPath);
    if (index < 0) return;
    for (const buffer of buffers.value.slice(index + 1)) cancelAutosave(buffer.relPath);
    buffers.value = buffers.value.slice(0, index + 1);
    if (!buffers.value.some((b) => b.relPath === activeRelPath.value)) {
      activeRelPath.value = relPath;
    }
  }

  /** 给定标签集合里的未保存项（供批量关闭前一次性确认，FR-EDITOR-32）。 */
  function dirtyAmong(relPaths: string[]): string[] {
    return relPaths.filter((relPath) => isDirty(relPath));
  }

  /** 关闭全部（清定时器，避免卸载后仍触发保存）。 */
  function closeAll(): void {
    for (const buffer of buffers.value) cancelAutosave(buffer.relPath);
    buffers.value = [];
    activeRelPath.value = null; scroll.clearScrolls();
  }
  return { activate, closeNote, followRename, followRenameUnder, closeUnder, reorderTab, closeOthers, closeToTheRight, dirtyAmong, closeAll };
}
