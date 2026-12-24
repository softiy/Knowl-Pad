//! 回收站域 IPC（PRD §5.3.8.1，M7 D-68）。字段为 camelCase，与 Rust 域返回逐项对应。
import { call, callVoid } from './client';

export interface TrashItem {
  trashId: string;
  originalRelPath: string;
  deletedAtMs: number;
  isDir: boolean;
  sizeBytes: number;
  childCount: number;
}

export interface TrashPage {
  items: TrashItem[];
  total: number;
  page: number;
  pageSize: number;
  warnings: string[];
}

/** 缺省 fail；`{ targetDir }` 是 Vault 相对目录（空串=根）。任何分支都不覆盖。 */
export type RestoreConflictPolicy = 'fail' | 'renameNew' | { targetDir: string };

export interface RestoreResult {
  relPath: string;
  /** 只表示 `renameNew` 改了文件名；targetDir 只是换目录时为 false。 */
  renamed: boolean;
}

export interface EmptyResult {
  deletedCount: number;
}

export interface CleanupResult {
  deletedCount: number;
  keptCount: number;
}

export const trashList = (page?: number): Promise<TrashPage> =>
  call<TrashPage>('trash_list', { args: { page } });

export const trashRestore = (
  trashId: string,
  onConflict?: RestoreConflictPolicy,
): Promise<RestoreResult> => call<RestoreResult>('trash_restore', { args: { trashId, onConflict } });

export const trashDeletePermanent = (trashId: string): Promise<void> =>
  callVoid('trash_delete_permanent', { args: { trashId } });

export const trashEmpty = (): Promise<EmptyResult> => call<EmptyResult>('trash_empty');

export const trashCleanupExpired = (): Promise<CleanupResult> => call<CleanupResult>('trash_cleanup_expired');
