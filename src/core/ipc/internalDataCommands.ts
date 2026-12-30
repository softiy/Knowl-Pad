//! 本地数据预览 / 重置 IPC（FR-SIG-04；D-70/DEBT-52 收口）。字段 camelCase，与 Rust 返回逐项对应。
import { call } from './client';
import type { VaultInfo } from './commands';

export interface InternalDataPreview {
  /** 回收站待删条目数（权威清单口径，与 trash_list.total 一致）。 */
  trashItems: number;
  /** `.knowlpad/backup` 下的待删备份条目数。 */
  backupEntries: number;
  /** 上述两类合计（trashItems + backupEntries）。 */
  totalEntries: number;
}

/** 只读统计：删除 `.knowlpad/` 会丢失的回收站条目与备份条目数。 */
export const internalDataPreview = (): Promise<InternalDataPreview> =>
  call<InternalDataPreview>('internal_data_preview');

/** ⚠️ 写操作：删除整个 `.knowlpad/` 并重建索引；UI 必须先做二次确认并展示待删条目数。 */
export const internalDataReset = (): Promise<VaultInfo> => call<VaultInfo>('internal_data_reset');
