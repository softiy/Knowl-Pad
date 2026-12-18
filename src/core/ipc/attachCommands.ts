//! 附件域 IPC 封装（PRD §5.3.2 / §5.3.2.1；M6 批次 0/4，D-58）。

import { call, callVoid } from './client';

/** 附件同名冲突策略：只允许自动编号或取消；不存在 overwrite（FR-ATTACH-05 不得覆盖）。 */
export type AttachmentConflict = 'renameNew' | 'cancel';

export interface ImportResult {
  relPath: string;
  /** 最终文件名（发生同名编号时为 `name 1.png`），插入 `![[name]]` 用。 */
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  /** 是否发生同名自动编号。 */
  renamed: boolean;
}

export interface AttachmentUnreferencedItem {
  relPath: string;
  name: string;
  ext: string;
  kind: 'attachment' | 'other';
  sizeBytes: number;
  mtimeMs: number;
}

/** 导入外部文件（用户拖入/选择授权）；targetDir 是最终目标目录（Vault 相对路径，缺省 attachments）。 */
export const attachmentImport = (
  source: string, targetDir?: string, onConflict?: AttachmentConflict,
): Promise<ImportResult> =>
  call<ImportResult>('attachment_import', { args: { source, targetDir, onConflict } });

/** 剪贴板图片落盘（base64，无 data: 前缀）；返回最终路径/名供编辑器插入引用。 */
export const attachmentPasteImage = (
  bytesB64: string, ext: string, targetDir?: string,
): Promise<ImportResult> =>
  call<ImportResult>('attachment_paste_image', { args: { bytesB64, ext, targetDir } });

/** FR-ATTACH-07：交系统默认程序打开（仅 Vault 内已存在文件）；应用自身不发网络请求。 */
export const attachmentOpen = (relPath: string): Promise<void> =>
  callVoid('attachment_open', { args: { relPath } });

/** FR-ATTACH-12：全局搜索的附件文件名入口。只匹配 name（大小写不敏感），不读正文，不进 note_fts。 */
export const attachmentSearchByName = (query: string): Promise<AttachmentUnreferencedItem[]> =>
  call<AttachmentUnreferencedItem[]>('attachment_search_by_name', { args: { query } });

/** FR-ATTACH-09：未被任何非 ambiguous 链接引用的非笔记文件清单（按 relPath 升序）。 */
export const attachmentUnreferencedList = (): Promise<AttachmentUnreferencedItem[]> =>
  call<AttachmentUnreferencedItem[]>('attachment_unreferenced_list');
