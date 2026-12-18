// FR-FILE-26：文件树内部拖拽的 state 与事件处理（与附件的外部文件拖入是两条入口，MIME 隔离）。
import { ref } from 'vue';
import { useFileOpsStore } from '../stores/fileOps';
import type { TreeRow } from '../types';

const DRAG_MIME = 'application/x-kp-tree-path';

export function useFileTreeDragMove() {
  const ops = useFileOpsStore();
  const dragSource = ref<string | null>(null);
  const dropDir = ref<string | null>(null);
  const dragPath = (event: DragEvent): string =>
    event.dataTransfer?.getData(DRAG_MIME) || dragSource.value || '';

  function onDragStart(row: TreeRow, event: DragEvent): void {
    dragSource.value = row.relPath;
    event.dataTransfer?.setData(DRAG_MIME, row.relPath);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }
  function onDragOverRow(row: TreeRow, event: DragEvent): void {
    if (!row.isDir || dragSource.value === null) return;
    event.preventDefault();
    dropDir.value = row.relPath;
  }
  function onDropOnRow(row: TreeRow, event: DragEvent): void {
    event.preventDefault(); event.stopPropagation();
    const from = dragPath(event); dropDir.value = null; dragSource.value = null;
    if (row.isDir && from) void ops.moveByDrop(from, row.relPath);
  }
  function onRootDrop(event: DragEvent): void {
    const from = dragPath(event); dropDir.value = null; dragSource.value = null;
    if (from) void ops.moveByDrop(from, '');
  }
  function onDragEnd(): void { dragSource.value = null; dropDir.value = null; }
  return { dropDir, onDragStart, onDragEnd, onDragOverRow, onDropOnRow, onRootDrop };
}
