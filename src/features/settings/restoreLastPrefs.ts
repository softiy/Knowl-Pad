/**
 * FR-VAULT-06：启动时恢复上次知识库的开关（全局 preference）。
 *
 * 后端键固定为 `vault.restore_last`（`storage/global.rs::PREF_RESTORE_LAST`，缺省/非法值按开启处理），
 * 前端只读写同一键；写走 500ms 防抖批量提交，下次启动由 `restore_last_vault` 读取生效。
 */
import { ref } from 'vue';
import { schedulePreferenceSet } from '@core/ipc/preferences';

export const PREF_RESTORE_LAST = 'vault.restore_last';
export const DEFAULT_RESTORE_LAST = true;

/** 与后端 `restore_last_enabled` 同口径：`false` / `0` 才关闭，其余（含缺失）按开启。 */
export function normalizeRestoreLast(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') return raw.trim() !== 'false' && raw.trim() !== '0';
  return DEFAULT_RESTORE_LAST;
}

export function createRestoreLastPrefs() {
  const restoreLast = ref(DEFAULT_RESTORE_LAST);
  function applySaved(values: Record<string, unknown>): void {
    restoreLast.value = normalizeRestoreLast(values[PREF_RESTORE_LAST]);
  }
  function setRestoreLast(value: boolean): void {
    restoreLast.value = value;
    schedulePreferenceSet({ [PREF_RESTORE_LAST]: value });
  }
  return { restoreLast, applySaved, setRestoreLast };
}
