// M7 回收站设置（D-59/PRD §4.11.3）：全局 preference；默认 30 天 / 开启，非法值回落默认。
import { ref } from 'vue';
import { schedulePreferenceSet } from '@core/ipc/preferences';

export const TRASH_PREF_KEYS = ['trash.expireDays', 'trash.autoExpire'] as const;
export const DEFAULT_TRASH_EXPIRE_DAYS = 30;
export const MAX_TRASH_EXPIRE_DAYS = 3650;

export function normalizeTrashExpireDays(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_TRASH_EXPIRE_DAYS
    ? raw : DEFAULT_TRASH_EXPIRE_DAYS;
}

export function createTrashPrefs() {
  const trashExpireDays = ref(DEFAULT_TRASH_EXPIRE_DAYS);
  const trashAutoExpire = ref(true);
  function applySaved(values: Record<string, unknown>): void {
    trashExpireDays.value = normalizeTrashExpireDays(values['trash.expireDays']);
    const auto = values['trash.autoExpire'];
    trashAutoExpire.value = typeof auto === 'boolean' ? auto : true;
  }
  function setTrashExpireDays(value: number): void {
    trashExpireDays.value = normalizeTrashExpireDays(value);
    schedulePreferenceSet({ 'trash.expireDays': trashExpireDays.value });
  }
  function setTrashAutoExpire(value: boolean): void {
    trashAutoExpire.value = value;
    schedulePreferenceSet({ 'trash.autoExpire': value });
  }
  return { trashExpireDays, trashAutoExpire, applySaved, setTrashExpireDays, setTrashAutoExpire };
}
