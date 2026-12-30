export { SETTING_CATEGORIES, SETTING_ITEMS, itemsOf } from './catalog';
export type { SettingItem, SettingScope, WiredSettingId } from './catalog';
export { useSettingsStore } from './store';
export { default as SettingsPanel } from './components/SettingsPanel.vue';
export { filterSettingCategories, matchesSettingQuery, normalizeSettingQuery } from './search';
export type { SettingCategoryGroup } from './search';
export {
  buildSettingsExport, parseSettingsImport, pickTransferValues, serializeSettingsExport,
  SETTINGS_EXPORT_FORMAT, SETTINGS_EXPORT_VERSION,
  TRANSFER_DEFAULTS, TRANSFER_SETTING_KEYS,
} from './transfer';
export { readFileText, settingsExportFileName, triggerJsonDownload } from './transferIo';
export type { SettingsExportFile, SettingsImportResult, TransferSettingKey, TransferSettingValues } from './transfer';
export { DEFAULT_RESTORE_LAST, PREF_RESTORE_LAST, normalizeRestoreLast } from './restoreLastPrefs';
export { INTERNAL_DATA_RESET_EVENT, emitInternalDataReset } from './localData';
