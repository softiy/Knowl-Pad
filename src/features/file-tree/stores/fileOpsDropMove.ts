// FR-FILE-26：把“拖到文件夹/根”转换成既有 move 对话框的初始路径（纯函数，便于单测）。
import { normalizeRelPath } from '../logic';
import { dirOf, joinRel, makeDialog, type FileOpDialog } from './fileOpsDialogState';

export interface DropMovePlan {
  dialog?: FileOpDialog;
  notice?: string;
  error?: boolean;
}

export function planDropMove(from: string, toDir: string): DropMovePlan {
  if (toDir === from || toDir.startsWith(`${from}/`)) {
    return { notice: '不能把文件夹移动到自身或其子目录', error: true };
  }
  const name = from.split('/').pop() ?? '';
  if (!name) return { notice: '无效的源路径', error: true };
  const to = joinRel(toDir, name);
  if (normalizeRelPath(to) === normalizeRelPath(from)) return { notice: '已在当前目录' };
  return { dialog: makeDialog('move', from, dirOf(from), to) };
}
