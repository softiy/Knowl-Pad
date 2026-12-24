// 删除目录的可取消批删除（FR-TRASH-10 / D-68）：进度经 kp://trash/progress，最终以命令返回为准。
import { reactive } from 'vue';
import { asKpError } from '@core/ipc/errors';
import { onTrashProgress } from '@core/ipc/events';
import { trashDeleteBatch, trashDeleteCancel } from '@core/ipc/trashCommands';
import { fileDelete } from '@core/ipc/commands';
import { useEditorStore } from '@features/editor';
import { useFileTreeStore } from './fileTree';

export interface BatchDeleteState {
  operationId: string | null;
  phase: 'moving' | 'rollingBack' | null;
  done: number;
  total: number;
  error: string | null;
}

export const batchDeleteState = reactive<BatchDeleteState>({
  operationId: null, phase: null, done: 0, total: 0, error: null,
});

let unlisten: (() => void) | null = null;
let seq = 0;

function newOperationId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  seq += 1;
  return `op-${Date.now()}-${seq}`;
}

function clearState(): void {
  if (unlisten) { unlisten(); unlisten = null; }
  batchDeleteState.operationId = null;
  batchDeleteState.phase = null;
  batchDeleteState.done = 0;
  batchDeleteState.total = 0;
}

/** 返回 null 表示用户取消且已回滚（不是失败）。 */
export async function deleteDirectoryBatch(target: string): Promise<{ relPath: string; trashedCount: number } | null> {
  if (batchDeleteState.operationId !== null) throw new Error('已有批删除正在进行，请等待完成或取消');
  const operationId = newOperationId();
  batchDeleteState.operationId = operationId;
  batchDeleteState.phase = 'moving';
  batchDeleteState.done = 0;
  batchDeleteState.total = 0;
  batchDeleteState.error = null;
  try {
    unlisten = await onTrashProgress((p) => {
      if (p.operationId !== operationId) return;
      batchDeleteState.phase = p.phase;
      batchDeleteState.done = p.done;
      batchDeleteState.total = p.total;
    });
    return await trashDeleteBatch(target, true, operationId);
  } catch (err) {
    if (asKpError(err).code === 'E_CANCELLED') return null;
    throw err;
  } finally {
    clearState();
  }
}

export async function cancelDirectoryBatch(): Promise<void> {
  const operationId = batchDeleteState.operationId;
  if (operationId === null) return;
  try {
    // 命令可能还在订阅事件/首次 invoke 的途中（backend 尚未注册）；未知 ID 会幂等返回。
    // 只要本地作业仍活动，就稍后重试，直到后端接住取消、作业结束或超时。
    for (let i = 0; i < 200; i += 1) {
      if (batchDeleteState.operationId !== operationId) return;
      await trashDeleteCancel(operationId);
      if (batchDeleteState.operationId !== operationId) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    batchDeleteState.error = '取消请求未被后端接住，请稍后重试';
  } catch (err) {
    batchDeleteState.error = asKpError(err).message;
  }
}

export function resetDirectoryBatchState(): void {
  clearState();
  batchDeleteState.error = null;
}

/** 文件树删除入口：目录走批删除，普通文件仍走原 file_delete；返回是否取消。 */
export async function deleteFromTree(
  target: string, isDir: boolean, onNotice: (message: string) => void,
): Promise<boolean> {
  const editorStore = useEditorStore();
  const result = isDir ? await deleteDirectoryBatch(target) : await fileDelete(target, true);
  if (result === null) { onNotice('已取消批量删除，未删除任何文件'); return true; }
  editorStore.closeUnder(target);
  useFileTreeStore().pathRemoved(target);
  onNotice(`已移入回收站（${result.trashedCount} 项）`);
  return false;
}
