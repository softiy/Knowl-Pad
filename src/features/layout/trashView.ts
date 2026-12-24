// 布局层的回收站/图谱互斥编排（纯 store 组合；单独成文件避免 workspace store 超 CODE-11 行数）。
interface GraphLike { close(): void }
interface TrashLike { visible: boolean; open(): Promise<void>; close(): void }

export function createTrashViewControls(graph: GraphLike, trash: TrashLike) {
  async function openTrash(): Promise<void> {
    graph.close();
    await trash.open();
  }
  async function toggleTrash(): Promise<void> {
    if (trash.visible) trash.close();
    else await openTrash();
  }
  return { openTrash, toggleTrash };
}
