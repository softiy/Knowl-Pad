/**
 * 设置页状态（FR-SET-01/03/05/06/07/08/20/21；FR-VAULT-06）。
 *
 * 作用域（FR-SET-04 / D-52）：全局设置写 preference；Vault 级目前只接入 `ui.showHiddenFiles`（写 vault_state，
 * 切 Vault 不串，作为 AC-SET-02 的替代验证）；附件策略/目录由设置面板经 vault_state 通路读写（store 不认识）。
 *
 * 启动时序：外观必须在**首次渲染前**应用到 document —— 由 `app/bootstrap.ts` 在 mount 前 await
 * `init()`（真机 8.6 的根因正是 init 从没被调用，重启后主题/字号/缩放全回默认）。
 *
 * 拆分（CODE-11）：主题/外观/自动保存在 `appearancePrefs.ts`，图谱/回收站/启动恢复各自的小工厂，
 * 恢复默认与导入导出动作在 `settingsActions.ts`（白名单与校验在 `transfer.ts`）；这里只做状态容器与注入。
 */
import { ref } from 'vue';
import { defineStore } from 'pinia';
import { asKpError } from '@core/ipc/errors';
import { preferenceGet } from '@core/ipc/commands';
import { PREF_FONT_SIZE, PREF_ZOOM } from '@core/theme';
import { GRAPH_PREF_KEYS } from '@features/graph/logic';
import { createAppearancePrefs } from './appearancePrefs';
import { createGraphPrefs } from './graphPrefs';
import { createTrashPrefs, TRASH_PREF_KEYS } from './trashPrefs';
import { PREF_RESTORE_LAST, createRestoreLastPrefs } from './restoreLastPrefs';
import { createSettingsActions } from './settingsActions';

/** Vault 作用域设置（AC-SET-02）：读/写由布局层注入；store 不认识 vault_state。 */
function createVaultScopeState() {
  const showHidden = ref(false);
  let vaultScope: { read(): Promise<boolean>; write(value: boolean): Promise<void> } | null = null;
  function configureVaultScope(deps: { read(): Promise<boolean>; write(value: boolean): Promise<void> }): void {
    vaultScope = deps;
  }
  async function loadVaultScope(): Promise<void> {
    showHidden.value = vaultScope === null ? false : await vaultScope.read();
  }
  /** 写 Vault 级设置：走注入的 vault_state 通路（不能写 preference，否则会串 Vault）。 */
  async function setShowHidden(next: boolean): Promise<void> {
    showHidden.value = next;
    if (vaultScope !== null) await vaultScope.write(next);
  }
  return { showHidden, configureVaultScope, loadVaultScope, setShowHidden };
}

export const useSettingsStore = defineStore('settings', () => {
  const isOpen = ref(false);
  const appearance = createAppearancePrefs();
  const graph = createGraphPrefs();
  const trash = createTrashPrefs();
  const restoreLast = createRestoreLastPrefs();
  const vaultScope = createVaultScopeState();
  const actions = createSettingsActions({
    appearance, graph, trash, restoreLast, setShowHidden: vaultScope.setShowHidden,
  });

  function open(): void { isOpen.value = true; }
  function close(): void { isOpen.value = false; }

  async function init(): Promise<void> {
    await appearance.init();
    try {
      const stored = (await preferenceGet([
        PREF_FONT_SIZE, PREF_ZOOM, ...GRAPH_PREF_KEYS, ...TRASH_PREF_KEYS, PREF_RESTORE_LAST,
      ])).values;
      appearance.applyStored(stored);
      graph.applySaved(stored);
      trash.applySaved(stored);
      restoreLast.applySaved(stored);
    } catch (err) {
      console.warn('外观设置读取失败，使用默认值', asKpError(err).message);
    }
  }

  return {
    isOpen,
    theme: appearance.theme, fontSize: appearance.fontSize, zoom: appearance.zoom,
    autosaveDelayMs: appearance.autosaveDelayMs, showHidden: vaultScope.showHidden,
    graphHops: graph.graphHops, graphThreshold: graph.graphThreshold, graphColorBy: graph.graphColorBy,
    graphShowOrphans: graph.graphShowOrphans, graphShowDangling: graph.graphShowDangling,
    restoreLast: restoreLast.restoreLast,
    trashExpireDays: trash.trashExpireDays, trashAutoExpire: trash.trashAutoExpire,
    configureVaultScope: vaultScope.configureVaultScope, configureAutosave: appearance.configureAutosave,
    loadVaultScope: vaultScope.loadVaultScope, setShowHidden: vaultScope.setShowHidden,
    setRestoreLast: restoreLast.setRestoreLast,
    open, close, init,
    setTheme: appearance.setTheme, toggleTheme: appearance.toggleTheme, setFontSize: appearance.setFontSize,
    setZoom: appearance.setZoom, setAutosaveDelay: appearance.setAutosaveDelay,
    setGraphHops: graph.setGraphHops, setGraphThreshold: graph.setGraphThreshold, setGraphColorBy: graph.setGraphColorBy,
    setGraphShowOrphans: graph.setGraphShowOrphans, setGraphShowDangling: graph.setGraphShowDangling,
    setTrashExpireDays: trash.setTrashExpireDays, setTrashAutoExpire: trash.setTrashAutoExpire,
    exportSettings: actions.exportSettings, applyTransferValues: actions.applyTransferValues,
    restoreDefault: actions.restoreDefault, restoreAllDefaults: actions.restoreAllDefaults,
  };
});
