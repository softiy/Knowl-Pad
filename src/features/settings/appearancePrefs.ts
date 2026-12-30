/**
 * 主题 / 外观 / 自动保存防抖状态工厂（FR-SET-03/07/20/21/22/23；FR-EDITOR-30；8.6/S2 回归）。
 *
 * 为什么从 store 抽出：settings store 的 setup 函数受 ESLint max-lines-per-function(80) 约束；
 * 这里集中「启动读取 → 夹取 → 立即应用 → 防抖写回」与 system 主题监听编排，store 只做容器与注入。
 */
import { computed, ref, shallowRef } from 'vue';
import { schedulePreferenceSet } from '@core/ipc/preferences';
import {
  applyEditorAppearance, applyTheme, DEFAULT_THEME, FONT_SIZE_MAX, FONT_SIZE_MIN, loadTheme,
  PREF_FONT_SIZE, PREF_ZOOM, persistTheme, watchSystemTheme, type ThemeMode, ZOOM_MAX, ZOOM_MIN,
} from '@core/theme';
import {
  AUTOSAVE_DEFAULT_MS, clampAutosaveDelay, persistAutosaveDelay, readAutosaveDelay,
} from '@features/editor/stores/editor_settings';
import { DEFAULT_FONT_SIZE, DEFAULT_ZOOM_PERCENT } from './transfer';

/**
 * 自动保存防抖的读写注入。
 *
 * 为什么需要注入而不是直接 import 编辑器 store：FR-SET 域与编辑器域是平级 feature（FE-02 禁止横向依赖），
 * 且「自动保存定时器真正读哪个值」只有编辑器知道 —— 由布局层把两侧接成**单一来源**，
 * 否则设置面板改了值、编辑器定时器还读旧值（真机 S2 的"改了 2000 重启又回 1000"同源）。
 */
interface AutosaveScope {
  get(): number;
  set(ms: number): void;
}

/** 系统主题监听的注册/注销编排：只有 system 模式挂监听，其余模式必须注销（系统变化不得覆盖手选）。 */
function createSystemThemeSync(isSystemMode: () => boolean): { sync(): void } {
  let unwatch: (() => void) | null = null;
  return {
    sync(): void {
      unwatch?.();
      unwatch = null;
      if (!isSystemMode()) return;
      unwatch = watchSystemTheme(() => {
        // 监听已随模式注销；这里再判一次，防「注销与事件派发同帧」的竞态覆盖用户手选。
        if (isSystemMode()) applyTheme('system');
      });
    },
  };
}

/** 把库里读到的数夹取到允许区间；非数字/缺失保持当前值（坏值不能撑坏界面）。 */
function clampStored(current: number, raw: unknown, min: number, max: number): number {
  return typeof raw === 'number' ? Math.min(max, Math.max(min, Math.round(raw))) : current;
}

export function createAppearancePrefs() {
  const theme = ref<ThemeMode>(DEFAULT_THEME);
  const fontSize = ref(DEFAULT_FONT_SIZE);
  const zoom = ref(DEFAULT_ZOOM_PERCENT);
  const autosaveFallbackMs = ref(AUTOSAVE_DEFAULT_MS);
  const autosaveScope = shallowRef<AutosaveScope | null>(null);
  const systemThemeSync = createSystemThemeSync(() => theme.value === 'system');

  /** 启动第一步：主题在首次渲染前应用（FR-SET-20/21、8.6），并读回自动保存防抖。 */
  async function init(): Promise<void> {
    theme.value = await loadTheme();
    applyTheme(theme.value);
    systemThemeSync.sync();
    const autosave = await readAutosaveDelay();
    if (autosave !== null) autosaveFallbackMs.value = autosave;
  }

  /** 启动第二步：把库里读到的字号/缩放夹取并立即应用（坏值不能撑坏界面）。 */
  function applyStored(values: Record<string, unknown>): void {
    fontSize.value = clampStored(fontSize.value, values[PREF_FONT_SIZE], FONT_SIZE_MIN, FONT_SIZE_MAX);
    zoom.value = clampStored(zoom.value, values[PREF_ZOOM], ZOOM_MIN, ZOOM_MAX);
    applyEditorAppearance({ fontSize: fontSize.value, zoom: zoom.value });
  }

  /** 把设置面板的自动保存控件接到编辑器的真实定时器来源（由布局层调用一次）。 */
  function configureAutosave(deps: AutosaveScope): void { autosaveScope.value = deps; }

  /** 对外展示值：接线后读编辑器当前值（工具栏与设置面板同源）；未接线时用本地回退值。 */
  const autosaveDelayMs = computed<number>(() => {
    const scope = autosaveScope.value;
    return scope === null ? autosaveFallbackMs.value : clampAutosaveDelay(scope.get());
  });

  function setTheme(next: ThemeMode): void {
    theme.value = next;
    applyTheme(next);
    persistTheme(next);
    systemThemeSync.sync();
  }

  /** 「切换主题」命令：在 light/dark 间切换（system 按其解析结果取反）。 */
  function toggleTheme(): void {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    setTheme(current === 'dark' ? 'light' : 'dark');
  }

  function setFontSize(px: number): void {
    const next = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(px)));
    fontSize.value = next;
    applyEditorAppearance({ fontSize: next });
    schedulePreferenceSet({ [PREF_FONT_SIZE]: next });
  }

  function setZoom(percent: number): void {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(percent)));
    zoom.value = next;
    applyEditorAppearance({ zoom: next });
    schedulePreferenceSet({ [PREF_ZOOM]: next });
  }

  function setAutosaveDelay(ms: number): void {
    const next = clampAutosaveDelay(ms);
    autosaveFallbackMs.value = next;
    const scope = autosaveScope.value;
    // 接线后由编辑器 store 唯一落盘（它自己的 setter 会持久化），避免两处各写一份偏好。
    if (scope !== null) scope.set(next);
    else persistAutosaveDelay(next);
  }

  /** FR-SET-06 全部恢复默认：主题/字号/缩放/自动保存即时回到默认（preference 批次由 action 统一落盘）。 */
  function applyDefaultAppearance(): void {
    theme.value = DEFAULT_THEME;
    applyTheme(theme.value);
    systemThemeSync.sync();
    fontSize.value = DEFAULT_FONT_SIZE;
    zoom.value = DEFAULT_ZOOM_PERCENT;
    applyEditorAppearance({ fontSize: fontSize.value, zoom: zoom.value });
    autosaveFallbackMs.value = AUTOSAVE_DEFAULT_MS;
    autosaveScope.value?.set(AUTOSAVE_DEFAULT_MS);
  }

  return {
    theme, fontSize, zoom, autosaveFallbackMs, autosaveDelayMs,
    init, applyStored, applyDefaultAppearance, configureAutosave,
    setTheme, toggleTheme, setFontSize, setZoom, setAutosaveDelay,
  };
}
