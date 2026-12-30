/**
 * 设置的恢复默认 / 导入导出动作层（FR-SET-06/08；P1-01）。
 *
 * 为什么从 store 抽出：Pinia setup store 受 CODE-11 的函数上限约束，且「哪些键恢复默认、如何即时生效」
 * 是独立于状态容器的编排逻辑；这里只依赖注入的 refs / setter，便于单测与复用。
 */
import { schedulePreferenceSet } from '@core/ipc/preferences';
import type { WiredSettingId } from './catalog';
import type { createAppearancePrefs } from './appearancePrefs';
import type { createGraphPrefs } from './graphPrefs';
import type { createTrashPrefs } from './trashPrefs';
import type { createRestoreLastPrefs } from './restoreLastPrefs';
import {
  TRANSFER_DEFAULTS, buildSettingsExport, type SettingsExportFile, type TransferSettingValues,
} from './transfer';

export interface SettingsActionSources {
  appearance: ReturnType<typeof createAppearancePrefs>;
  graph: ReturnType<typeof createGraphPrefs>;
  trash: ReturnType<typeof createTrashPrefs>;
  restoreLast: ReturnType<typeof createRestoreLastPrefs>;
  setShowHidden(value: boolean): Promise<void>;
}

/** 当前可迁移设置快照（白名单键；不含 vault_state 与无关偏好）。 */
export function currentTransferValues(sources: SettingsActionSources): TransferSettingValues {
  return {
    'editor.autosaveDelayMs': sources.appearance.autosaveDelayMs.value,
    'appearance.theme': sources.appearance.theme.value,
    'appearance.editorFontSize': sources.appearance.fontSize.value,
    'appearance.zoomPercent': sources.appearance.zoom.value,
    'vault.restore_last': sources.restoreLast.restoreLast.value,
    'graph.hops': sources.graph.graphHops.value,
    'graph.nodeThreshold': sources.graph.graphThreshold.value,
    'graph.colorBy': sources.graph.graphColorBy.value,
    'graph.showOrphans': sources.graph.graphShowOrphans.value,
    'graph.showDangling': sources.graph.graphShowDangling.value,
    'trash.expireDays': sources.trash.trashExpireDays.value,
    'trash.autoExpire': sources.trash.trashAutoExpire.value,
  };
}

/** 导出当前设置快照（只含白名单键；不含界面状态与无关偏好）。 */
function exportSettings(sources: SettingsActionSources): SettingsExportFile {
  return buildSettingsExport(currentTransferValues(sources));
}

/** 应用导入值：只处理出现的键（缺省项保持现值）；走既有 setter ⇒ 即时生效 + 防抖批量落盘。 */
function applyTransferValues(sources: SettingsActionSources, values: TransferSettingValues): void {
  const app = sources.appearance;
  if (values['appearance.theme'] !== undefined) app.setTheme(values['appearance.theme']);
  if (values['appearance.editorFontSize'] !== undefined) app.setFontSize(values['appearance.editorFontSize']);
  if (values['appearance.zoomPercent'] !== undefined) app.setZoom(values['appearance.zoomPercent']);
  if (values['editor.autosaveDelayMs'] !== undefined) app.setAutosaveDelay(values['editor.autosaveDelayMs']);
  if (values['vault.restore_last'] !== undefined) sources.restoreLast.setRestoreLast(values['vault.restore_last']);
  if (values['graph.hops'] !== undefined) sources.graph.setGraphHops(values['graph.hops']);
  if (values['graph.nodeThreshold'] !== undefined) sources.graph.setGraphThreshold(values['graph.nodeThreshold']);
  if (values['graph.colorBy'] !== undefined) sources.graph.setGraphColorBy(values['graph.colorBy']);
  if (values['graph.showOrphans'] !== undefined) sources.graph.setGraphShowOrphans(values['graph.showOrphans']);
  if (values['graph.showDangling'] !== undefined) sources.graph.setGraphShowDangling(values['graph.showDangling']);
  if (values['trash.expireDays'] !== undefined) sources.trash.setTrashExpireDays(values['trash.expireDays']);
  if (values['trash.autoExpire'] !== undefined) sources.trash.setTrashAutoExpire(values['trash.autoExpire']);
}

/** 单项恢复默认；Vault 级附件设置（attachmentPolicy/attachmentDir）由设置面板经 vault_state 处理。 */
async function restoreDefault(sources: SettingsActionSources, wired: WiredSettingId): Promise<void> {
  const app = sources.appearance;
  switch (wired) {
    case 'theme': app.setTheme(TRANSFER_DEFAULTS['appearance.theme']); break;
    case 'editorFontSize': app.setFontSize(TRANSFER_DEFAULTS['appearance.editorFontSize']); break;
    case 'zoomPercent': app.setZoom(TRANSFER_DEFAULTS['appearance.zoomPercent']); break;
    case 'autosaveDelayMs': app.setAutosaveDelay(TRANSFER_DEFAULTS['editor.autosaveDelayMs']); break;
    case 'graphHops': sources.graph.setGraphHops(TRANSFER_DEFAULTS['graph.hops']); break;
    case 'graphThreshold': sources.graph.setGraphThreshold(TRANSFER_DEFAULTS['graph.nodeThreshold']); break;
    case 'graphColorBy': sources.graph.setGraphColorBy(TRANSFER_DEFAULTS['graph.colorBy']); break;
    case 'graphShowOrphans': sources.graph.setGraphShowOrphans(TRANSFER_DEFAULTS['graph.showOrphans']); break;
    case 'graphShowDangling': sources.graph.setGraphShowDangling(TRANSFER_DEFAULTS['graph.showDangling']); break;
    case 'trashExpireDays': sources.trash.setTrashExpireDays(TRANSFER_DEFAULTS['trash.expireDays']); break;
    case 'trashAutoExpire': sources.trash.setTrashAutoExpire(TRANSFER_DEFAULTS['trash.autoExpire']); break;
    case 'restoreLast': sources.restoreLast.setRestoreLast(TRANSFER_DEFAULTS['vault.restore_last']); break;
    case 'showHidden': await sources.setShowHidden(false); break;
    case 'attachmentPolicy':
    case 'attachmentDir': break;
  }
}

/** 全部恢复默认：外观即时应用 + 全部可迁移键一次批量落盘（500ms 窗口合并为一个 preference_set）。 */
async function restoreAllDefaults(sources: SettingsActionSources): Promise<void> {
  const defaults: Record<string, unknown> = { ...TRANSFER_DEFAULTS };
  sources.appearance.applyDefaultAppearance();
  sources.graph.applySaved(defaults);
  sources.trash.applySaved(defaults);
  sources.restoreLast.applySaved(defaults);
  schedulePreferenceSet(defaults);
  await sources.setShowHidden(false);
}

export function createSettingsActions(sources: SettingsActionSources) {
  return {
    exportSettings: () => exportSettings(sources),
    applyTransferValues: (values: TransferSettingValues) => { applyTransferValues(sources, values); },
    restoreDefault: (wired: WiredSettingId) => restoreDefault(sources, wired),
    restoreAllDefaults: () => restoreAllDefaults(sources),
  };
}
