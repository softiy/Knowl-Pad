import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import {
  applyEditorAppearance,
  applyTheme,
  contrastRatio,
  DEFAULT_THEME,
  loadTheme,
  resolveTheme,
  THEME_TOKENS,
  tokensFor,
  watchSystemTheme,
} from '@core/theme';
import { preferenceGet, vaultList, vaultStateGet, vaultStateSet } from '@core/ipc/commands';
import { internalDataPreview, internalDataReset } from '@core/ipc/internalDataCommands';
import { schedulePreferenceSet } from '@core/ipc/preferences';
import {
  DEFAULT_RESTORE_LAST, INTERNAL_DATA_RESET_EVENT, PREF_RESTORE_LAST, SETTING_CATEGORIES, SETTING_ITEMS,
  SettingsPanel, TRANSFER_DEFAULTS, TRANSFER_SETTING_KEYS, buildSettingsExport, filterSettingCategories,
  matchesSettingQuery, normalizeSettingQuery, normalizeRestoreLast, parseSettingsImport,
  pickTransferValues, serializeSettingsExport, settingsExportFileName, triggerJsonDownload, useSettingsStore,
} from '@features/settings';
import { useVaultStore } from '@features/vault';
import { COMMANDS, searchCommands } from '@features/palette';

const internalData = vi.hoisted(() => ({
  preview: vi.fn(async () => ({ trashItems: 0, backupEntries: 0, totalEntries: 0 })),
  reset: vi.fn(async () => ({ root: 'C:/vault-reset', displayName: 'vault-reset', vaultId: 7, caseInsensitiveFs: true })),
}));

vi.mock('@core/ipc/commands', () => ({
  preferenceGet: vi.fn(async (keys: string[]) => ({ values: Object.fromEntries(keys.map((k) => [k, undefined])) })),
  vaultStateGet: vi.fn(async (keys: string[]) => ({ values: Object.fromEntries(keys.map((k) => [k, undefined])) })),
  vaultStateSet: vi.fn(async () => undefined),
  vaultList: vi.fn(async () => []),
  systemInfo: vi.fn(async () => ({ platform: 'win32', arch: 'x64', version: '0.1.0' })),
}));
vi.mock('@core/ipc/internalDataCommands', () => ({
  internalDataPreview: internalData.preview,
  internalDataReset: internalData.reset,
}));
vi.mock('@core/ipc/preferences', () => ({
  schedulePreferenceSet: vi.fn(),
}));

const root = process.cwd();

/** 单测默认：所有偏好键都"没有存过"（= 首次启动）。 */
const emptyPreferenceGet = async (keys: string[] = []): Promise<{ values: Record<string, unknown> }> => ({
  values: Object.fromEntries(keys.map((key) => [key, undefined])),
});

/** jsdom 的 matchMedia 不会真的匹配媒体查询，系统配色必须用可控替身注入。 */
type MediaListener = (event: MediaQueryListEvent) => void;

interface MatchMediaStub {
  emit(matches: boolean): void;
  listenerCount(): number;
}

function stubMatchMedia(initialDark: boolean): MatchMediaStub {
  const listeners: MediaListener[] = [];
  const query = {
    matches: initialDark,
    addEventListener: (_type: 'change', listener: MediaListener) => {
      listeners.push(listener);
    },
    removeEventListener: (_type: 'change', listener: MediaListener) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
  };
  window.matchMedia = vi.fn(() => query as unknown as MediaQueryList) as unknown as typeof window.matchMedia;
  return {
    emit(matches: boolean): void {
      query.matches = matches;
      for (const listener of [...listeners]) listener({ matches } as MediaQueryListEvent);
    },
    listenerCount: () => listeners.length,
  };
}

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  vi.mocked(preferenceGet).mockReset();
  vi.mocked(preferenceGet).mockImplementation(emptyPreferenceGet);
  vi.mocked(schedulePreferenceSet).mockClear();
  vi.mocked(vaultStateGet).mockReset();
  vi.mocked(vaultStateGet).mockImplementation(async (keys: string[] = []) => ({
    values: Object.fromEntries(keys.map((key) => [key, undefined])),
  }));
  vi.mocked(vaultStateSet).mockReset();
  vi.mocked(vaultStateSet).mockResolvedValue(undefined);
  vi.mocked(vaultList).mockReset();
  vi.mocked(vaultList).mockResolvedValue([]);
  internalData.preview.mockReset();
  internalData.preview.mockImplementation(async () => ({ trashItems: 0, backupEntries: 0, totalEntries: 0 }));
  internalData.reset.mockReset();
  internalData.reset.mockImplementation(async () => ({
    root: 'C:/vault-reset', displayName: 'vault-reset', vaultId: 7, caseInsensitiveFs: true,
  }));
  window.matchMedia = originalMatchMedia;
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty('--kp-editor-font-size');
  document.documentElement.style.removeProperty('--kp-zoom');
});

describe('设置页分类（FR-SET-01/02，逐条对照 PRD §4.11.3）', () => {
  it('九个分类齐全（含「关于」；M6 D-56 删除隐私设置后移除「隐私」分类）', () => {
    expect(SETTING_CATEGORIES).toEqual(['编辑器', '外观', '文件与链接', '搜索', '图谱', '回收站', '更新', '索引', '关于']);
    expect(SETTING_ITEMS.some((i) => i.id === 'privacy.remoteImages')).toBe(false);
  });

  it('每一项都有默认值与作用域；主题默认「跟随系统」、字号默认 16px', () => {
    expect(SETTING_ITEMS.length).toBeGreaterThanOrEqual(33);
    for (const item of SETTING_ITEMS) {
      expect(item.defaultText.length).toBeGreaterThan(0);
      expect(['global', 'vault']).toContain(item.scope);
    }
    const theme = SETTING_ITEMS.find((i) => i.id === 'appearance.theme')!;
    expect(theme.defaultText).toBe('跟随系统');
    const font = SETTING_ITEMS.find((i) => i.id === 'appearance.editorFontSize')!;
    expect(font.defaultText).toBe('16px');
    // M5 接线 5 项 + M6 图谱 5 项 + 附件策略/目录 2 项（D-59）+ M7 回收站 2 项（D-68）+ FR-VAULT-06 启动恢复 1 项
    expect(SETTING_ITEMS.filter((i) => i.wired !== undefined).map((i) => i.wired)).toEqual([
      'autosaveDelayMs', 'theme', 'editorFontSize', 'zoomPercent',
      'attachmentPolicy', 'attachmentDir', 'showHidden', 'restoreLast',
      'graphHops', 'graphThreshold', 'graphColorBy', 'graphShowOrphans', 'graphShowDangling',
      'trashExpireDays', 'trashAutoExpire',
    ]);
  });

  it('「关于」分类显示运行时版本/平台信息（FR-SET-01；不显示「未接入」徽标）', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    store.open();
    const wrapper = mount(SettingsPanel);
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-group-关于"]').text()).toContain('关于');
    expect(wrapper.get('[data-testid="setting-info-about.version"]').text()).toBe('0.1.0');
    expect(wrapper.get('[data-testid="setting-info-about.platform"]').text()).toContain('win32');
    expect(wrapper.get('[data-testid="setting-info-about.license"]').text()).toContain('MIT OR Apache-2.0');
    expect(wrapper.get('[data-testid="setting-about.version"]').text()).not.toContain('未接入');
    wrapper.unmount();
  });
});


describe('M7 回收站设置（D-68）', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('默认 30 天 / 开启；非法天数回落默认；修改走全局 preference', () => {
    const store = useSettingsStore();
    expect(store.trashExpireDays).toBe(30);
    expect(store.trashAutoExpire).toBe(true);
    store.setTrashExpireDays(7);
    expect(store.trashExpireDays).toBe(7);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'trash.expireDays': 7 });
    store.setTrashExpireDays(0);
    expect(store.trashExpireDays).toBe(30);
    store.setTrashAutoExpire(false);
    expect(store.trashAutoExpire).toBe(false);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'trash.autoExpire': false });
  });

  it('设置面板真控件：修改天数与开关立即改 store 并走同一全局 preference', async () => {
    const store = useSettingsStore();
    store.open();
    const wrapper = mount(SettingsPanel);
    await flushPromises();
    const days = wrapper.get('[data-testid="settings-trash-expire-days"]');
    await days.setValue('7'); await days.trigger('change');
    expect(store.trashExpireDays).toBe(7);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'trash.expireDays': 7 });
    const auto = wrapper.get('[data-testid="settings-trash-auto-expire"]');
    await auto.setValue(false); await auto.trigger('change');
    expect(store.trashAutoExpire).toBe(false);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'trash.autoExpire': false });
    await days.setValue('0'); await days.trigger('change');
    expect(store.trashExpireDays).toBe(30);
    wrapper.unmount();
  });
});

describe('主题系统（FR-SET-20/21）', () => {
  beforeEach(() => applyTheme('light'));

  it('light/dark/system：system 依据系统偏好解析', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('applyTheme 写 <html data-theme>，无需重载即切换（FR-SET-21）', () => {
    applyTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    applyTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('两套主题的令牌不同（深色不是浅色的复制）', () => {
    const light = tokensFor('light');
    const dark = tokensFor('dark');
    expect(light.bg).not.toBe(dark.bg);
    expect(light.fg).not.toBe(dark.fg);
    expect(light.keyword).not.toBe(dark.keyword);
  });

  it('**可算的对比度断言**（FR-SET-25）：正文/次要文本/全部代码高亮色 ≥ 4.5:1', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = tokensFor(mode);
      expect(contrastRatio(t.fg, t.bg), mode + ' 正文').toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.muted, t.bg), mode + ' 次要').toBeGreaterThanOrEqual(4.5);
      for (const key of ['keyword', 'string', 'comment', 'number', 'literal', 'variable', 'heading', 'code', 'link', 'url']) {
        expect(contrastRatio(t[key]!, t.codeBg), mode + ' 高亮 ' + key).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('主题持久化走 preference（FR-SET-03/AC-SET-01）；坏值回落到默认', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.init();
    store.setTheme('dark');
    const { schedulePreferenceSet } = await import('@core/ipc/preferences');
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'appearance.theme': 'dark' });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(DEFAULT_THEME).toBe('system');

    const { preferenceGet } = await import('@core/ipc/commands');
    vi.mocked(preferenceGet).mockResolvedValueOnce({ values: { 'appearance.theme': 'nonsense' } } as never);
    expect(await loadTheme()).toBe('system');
  });

  it('字号/缩放写根节点 CSS 变量（FR-SET-22/23），并夹取范围', () => {
    applyEditorAppearance({ fontSize: 18, zoom: 120 });
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('18px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1.2');

    setActivePinia(createPinia());
    const store = useSettingsStore();
    store.setFontSize(99);
    expect(store.fontSize).toBe(24);
    store.setZoom(10);
    expect(store.zoom).toBe(80);
  });
});

describe('主题令牌落地（DEBT-18：高亮配色由变量驱动，不硬编码）', () => {
  const tokensCss = readFileSync(join(root, 'src/core/theme/tokens.css'), 'utf8');
  const markdownVue = readFileSync(join(root, 'src/features/editor/components/MarkdownView.vue'), 'utf8');

  it('tokens.css 让 CodeMirror 编辑区字号跟随 --kp-editor-font-size（8.6 编辑态跟随）', () => {
    // md-editor-v3 把 CodeMirror 字号写死成 14px；不覆盖时字号设置只影响阅读态。
    expect(tokensCss).toMatch(/#app \.cm-editor[\s\S]{0,200}var\(--kp-editor-font-size/);
  });

  it('tokens.css 覆盖 md-editor-v3 的固定 500px 高度，让编辑区填满（真机 2026-11-29 下半留白）', () => {
    // md-editor-v3 的 style.css 里 `.md-editor { height: 500px }`；不覆盖时大窗口只占上半屏。
    expect(tokensCss).toMatch(/#app \.md-editor\s*\{[^}]*height:\s*100%/);
  });

  it('tokens.css 复位浏览器默认 body margin（避免 100% 工作区出现页面级滚动条，真机 2026-11-29）', () => {
    expect(tokensCss).toMatch(/html,\s*body\s*\{[\s\S]*?margin:\s*0/);
    expect(tokensCss).toMatch(/html,\s*body\s*\{[\s\S]*?height:\s*100%/);
    expect(tokensCss).toMatch(/#app\s*\{[\s\S]*?height:\s*100%/);
  });

  it('tokens.css 为两套主题定义了全部高亮变量', () => {
    for (const theme of [':root', "[data-theme='dark']"]) {
      const block = tokensCss.slice(tokensCss.indexOf(theme), tokensCss.indexOf(theme) + 1800);
      for (const key of ['--kp-hl-keyword', '--kp-hl-string', '--kp-hl-comment', '--kp-hl-number', '--kp-hl-literal', '--kp-hl-var', '--kp-hl-heading', '--kp-hl-code', '--kp-hl-link', '--kp-hl-url']) {
        expect(block, theme + ' 缺少 ' + key).toContain(key + ':');
      }
    }
  });

  it('MarkdownView 的 kp-hl-* 颜色全部来自 var(--kp-hl-*)，没有残留硬编码 hex', () => {
    const hlRules = markdownVue.split('\n').filter((line) => line.includes('.kp-hl-') || line.includes('pre.kp-pre'));
    expect(hlRules.length).toBeGreaterThanOrEqual(12);
    for (const rule of hlRules) {
      expect(rule).not.toMatch(/color:\s*#[0-9a-f]{3,6}/i);
      expect(rule).not.toMatch(/background:\s*#[0-9a-f]{3,6}/i);
    }
    expect(markdownVue).toContain('var(--kp-hl-keyword)');
    expect(markdownVue).toContain('var(--kp-code-bg)');
  });

  it('THEME_TOKENS 与 tokens.css 的取值一致（防两处漂移）', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = THEME_TOKENS[mode];
      for (const [key, value] of Object.entries({ keyword: t.keyword, string: t.string, comment: t.comment, number: t.number, literal: t.literal, variable: t.variable, heading: t.heading, code: t.code, link: t.link, url: t.url })) {
        expect(tokensCss.toLowerCase(), mode + '/' + key).toContain(value.toLowerCase());
      }
    }
  });
});

describe('命令面板新增两条命令（批次 8）', () => {
  it('「打开设置」「切换主题」可被搜到', () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names).toContain('打开设置');
    expect(names).toContain('切换主题（浅色/深色）');
    expect(searchCommands('shezhi', COMMANDS)[0]?.name).toBe('打开设置');
    expect(searchCommands('zhuti', COMMANDS)[0]?.name).toBe('切换主题（浅色/深色）');
  });

  it('执行体会调用注入的 openSettings / toggleTheme', async () => {
    const calls: string[] = [];
    const settings = COMMANDS.find((c) => c.id === 'palette.settings')!;
    const theme = COMMANDS.find((c) => c.id === 'palette.toggle-theme')!;
    await settings.run({ openSettings: () => { calls.push('settings'); } } as never);
    await theme.run({ toggleTheme: () => { calls.push('theme'); } } as never);
    expect(calls).toEqual(['settings', 'theme']);
  });
});


describe('AC-SET-02：Vault 级设置隔离（vault_state，不是 preference）', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('作用域标记与实际写入路径一致：files.showHidden 标 Vault 且接线为 showHidden', () => {
    const item = SETTING_ITEMS.find((i) => i.id === 'files.showHidden')!;
    expect(item.scope).toBe('vault');
    expect(item.wired).toBe('showHidden');
    // 全局项不得被标成 vault（反之亦然）
    for (const global of SETTING_ITEMS.filter((i) => i.scope === 'global')) {
      expect([
        'theme', 'autosaveDelayMs', 'editorFontSize', 'zoomPercent', 'graphHops', 'graphThreshold',
        'graphColorBy', 'graphShowOrphans', 'graphShowDangling', 'trashExpireDays', 'trashAutoExpire',
        'restoreLast', undefined,
      ]).toContain(global.wired);
    }
  });

  it('Vault A 打开隐藏文件、切到 B 为关、切回 A 仍为开（不串）', async () => {
    const store = useSettingsStore();
    // 用一个「按 Vault 分桶」的假 vault_state 模拟后端（键与生产一致：ui.showHiddenFiles）
    const perVault = new Map<string, boolean>();
    let currentVault = 'A';
    store.configureVaultScope({
      read: async () => perVault.get(currentVault) ?? false,
      write: async (value) => {
        perVault.set(currentVault, value);
      },
    });

    await store.loadVaultScope();
    expect(store.showHidden).toBe(false);
    await store.setShowHidden(true);
    expect(perVault.get('A')).toBe(true);
    expect(store.showHidden).toBe(true);

    currentVault = 'B';
    await store.loadVaultScope();
    expect(store.showHidden, '切到 B 不得看到 A 的值').toBe(false);
    await store.setShowHidden(false);

    currentVault = 'A';
    await store.loadVaultScope();
    expect(store.showHidden, '切回 A 仍保留 A 的值').toBe(true);
  });

  it('同一时刻只写当前 Vault 的桶（不写全局 preference）', async () => {
    const { schedulePreferenceSet } = await import('@core/ipc/preferences');
    vi.mocked(schedulePreferenceSet).mockClear();
    const store = useSettingsStore();
    const perVault = new Map<string, boolean>();
    store.configureVaultScope({
      read: async () => perVault.get('A') ?? false,
      write: async (value) => {
        perVault.set('A', value);
      },
    });
    await store.setShowHidden(true);
    expect(perVault.get('A')).toBe(true);
    expect(schedulePreferenceSet, 'Vault 级设置不得走全局偏好').not.toHaveBeenCalledWith(
      expect.objectContaining({ 'files.showHidden': true }),
    );
  });
});
describe('启动初始化：从全局库恢复外观（8.6 回归）', () => {
  it('init 在挂载前把主题/字号/缩放 apply 到 document，并把越界旧值夹取回允许范围', async () => {
    vi.mocked(preferenceGet).mockImplementation(async (keys: string[] = []) => ({
      values: Object.fromEntries(keys.map((key) => [key, ({
        'appearance.theme': 'dark',
        'appearance.editorFontSize': 20,
        'appearance.zoomPercent': 125,
        'editor.autosaveDelayMs': 2000,
      } as Record<string, unknown>)[key]])),
    }));

    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.init();

    expect(document.documentElement.dataset.theme, '主题在首次渲染前已 apply').toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('20px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1.25');
    expect(store.fontSize).toBe(20);
    expect(store.zoom).toBe(125);
    expect(store.autosaveDelayMs, '自动保存防抖也随启动恢复').toBe(2000);

    // 手改库/旧版本写坏的越界值：必须夹取，不能把界面撑坏
    vi.mocked(preferenceGet).mockImplementation(async (keys: string[] = []) => ({
      values: Object.fromEntries(keys.map((key) => [key, ({
        'appearance.theme': 'nonsense',
        'appearance.editorFontSize': 99,
        'appearance.zoomPercent': 10,
      } as Record<string, unknown>)[key]])),
    }));
    const second = createPinia();
    setActivePinia(second);
    const store2 = useSettingsStore();
    await store2.init();
    expect(store2.theme, '坏主题回落默认（跟随系统）').toBe('system');
    expect(store2.fontSize).toBe(24);
    expect(store2.zoom).toBe(80);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('24px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('0.8');
  });
});

describe('跟随系统主题（8.5 回归）', () => {
  it('watchSystemTheme 监听系统深浅色变化，注销后不再回调', () => {
    const media = stubMatchMedia(false);
    const seen: boolean[] = [];
    const unwatch = watchSystemTheme((dark) => seen.push(dark));
    expect(media.listenerCount()).toBe(1);
    media.emit(true);
    media.emit(false);
    expect(seen).toEqual([true, false]);

    unwatch();
    expect(media.listenerCount()).toBe(0);
    media.emit(true);
    expect(seen).toEqual([true, false]);
  });

  it('旧 WebView 只有 addListener/removeListener 时走兜底（不能"以为监听了"）', () => {
    const listeners: MediaListener[] = [];
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: (listener: MediaListener) => listeners.push(listener),
      removeListener: (listener: MediaListener) => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    }) as unknown as MediaQueryList) as unknown as typeof window.matchMedia;

    const seen: boolean[] = [];
    const unwatch = watchSystemTheme((dark) => seen.push(dark));
    listeners.forEach((listener) => listener({ matches: true } as MediaQueryListEvent));
    expect(seen).toEqual([true]);
    unwatch();
    expect(listeners).toEqual([]);
  });

  it('system 模式下系统切深色 ⇒ data-theme 跟随；切到 light 后注销监听（不覆盖手选）', async () => {
    const media = stubMatchMedia(false);
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.init();
    expect(store.theme).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('light');

    media.emit(true);
    expect(document.documentElement.dataset.theme, '系统切深色后界面必须跟随').toBe('dark');

    store.setTheme('light');
    expect(media.listenerCount(), '非 system 模式必须注销监听').toBe(0);
    media.emit(true);
    expect(document.documentElement.dataset.theme, '手选 light 不得被系统变化覆盖').toBe('light');
  });
});

describe('自动保存防抖单一来源（S2 回归）', () => {
  it('接线后展示值跟随注入源，写入走注入而不是再写一份 preference', () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    const current = ref(1000);
    const written: number[] = [];
    store.configureAutosave({
      get: () => current.value,
      set: (ms) => {
        current.value = ms;
        written.push(ms);
      },
    });

    expect(store.autosaveDelayMs).toBe(1000);
    current.value = 2000;
    expect(store.autosaveDelayMs, '工具栏改值后设置面板必须看到同一个值').toBe(2000);

    store.setAutosaveDelay(2500);
    expect(written).toEqual([2500]);
    expect(store.autosaveDelayMs).toBe(2500);
    expect(schedulePreferenceSet, '落盘由编辑器 store 唯一负责').not.toHaveBeenCalledWith({
      'editor.autosaveDelayMs': 2500,
    });
  });

  it('未接线时退回本地持久化，并夹取到 0.5–5s', () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    store.setAutosaveDelay(9999);
    expect(store.autosaveDelayMs).toBe(5000);
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'editor.autosaveDelayMs': 5000 });
    store.setAutosaveDelay(100);
    expect(store.autosaveDelayMs).toBe(500);
  });

  it('设置面板的自动保存输入显示编辑器当前值，修改走注入（S2 双源回归）', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    const current = ref(1000);
    const written: number[] = [];
    store.configureAutosave({
      get: () => current.value,
      set: (ms) => {
        written.push(ms);
        current.value = ms;
      },
    });
    store.open();
    const wrapper = mount(SettingsPanel);
    const input = wrapper.get('[data-testid="settings-autosave"]');
    expect((input.element as HTMLInputElement).value).toBe('1000');

    current.value = 2000;
    await wrapper.vm.$nextTick();
    expect((input.element as HTMLInputElement).value, '工具栏改值后面板同步').toBe('2000');

    (input.element as HTMLInputElement).value = '2500';
    await input.trigger('change');
    expect(written).toEqual([2500]);
    wrapper.unmount();
  });
});

describe('8.7 命令面板：切换主题 / 打开设置（防回归）', () => {
  it('中文短语「设置」「打开设置」「切换主题」都能命中对应命令', () => {
    expect(searchCommands('设置', COMMANDS).map((c) => c.id)).toContain('palette.settings');
    expect(searchCommands('打开设置', COMMANDS)[0]?.id).toBe('palette.settings');
    expect(searchCommands('切换主题', COMMANDS)[0]?.id).toBe('palette.toggle-theme');
  });

  it('「切换主题」执行体走 settings store：data-theme 立即变且写回 preference', () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    applyTheme('light');
    const command = COMMANDS.find((c) => c.id === 'palette.toggle-theme')!;

    void command.run({ toggleTheme: () => store.toggleTheme() } as never);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(store.theme).toBe('dark');
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'appearance.theme': 'dark' });

    void command.run({ toggleTheme: () => store.toggleTheme() } as never);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'appearance.theme': 'light' });
  });

  it('「打开设置」执行体会打开设置面板；两条命令都在 registry 里', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    expect(store.isOpen).toBe(false);
    const command = COMMANDS.find((c) => c.id === 'palette.settings')!;
    await command.run({ openSettings: () => store.open() } as never);
    expect(store.isOpen).toBe(true);
    const ids = COMMANDS.map((c) => c.id);
    expect(ids).toContain('palette.settings');
    expect(ids).toContain('palette.toggle-theme');
  });
});

/** 打开设置面板并等首屏异步（system_info / 附件设置 / 本地数据计数）落定。 */
async function mountOpenPanel() {
  setActivePinia(createPinia());
  const store = useSettingsStore();
  const vault = useVaultStore();
  store.open();
  const wrapper = mount(SettingsPanel);
  await flushPromises();
  return { store, vault, wrapper };
}

describe('FR-SET-05 设置搜索（P1-01）', () => {
  it('纯函数：按标签/键名/分类大小写不敏感匹配，空查询恢复全部', () => {
    expect(normalizeSettingQuery('  GRAPH.Hops ')).toBe('graph.hops');
    const all = filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, '');
    expect(all.map((g) => g.name)).toEqual([...SETTING_CATEGORIES]);
    expect(all.reduce((n, g) => n + g.items.length, 0)).toBe(SETTING_ITEMS.length);
    const graph = filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, '图谱');
    expect(graph.filter((g) => g.items.length > 0).map((g) => g.name)).toEqual(['图谱']);
    expect(graph.find((g) => g.name === '图谱')!.items).toHaveLength(5);
    const byKey = filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, 'GRAPH.HOPS');
    expect(byKey.filter((g) => g.items.length > 0).flatMap((g) => g.items.map((i) => i.id))).toEqual(['graph.hops']);
    const byCategory = filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, '外观');
    expect(byCategory.find((g) => g.name === '外观')!.items).toHaveLength(6);
    const themeItem = SETTING_ITEMS.find((i) => i.id === 'appearance.theme')!;
    expect(matchesSettingQuery(themeItem, '  APPEARANCE.THEME ')).toBe(true);
    expect(matchesSettingQuery(themeItem, '主题')).toBe(true);
    expect(matchesSettingQuery(themeItem, '外观')).toBe(true);
    expect(matchesSettingQuery(themeItem, '不存在的词')).toBe(false);
    const restore = SETTING_ITEMS.find((i) => i.id === 'vault.restore_last')!;
    expect(matchesSettingQuery(restore, '恢复')).toBe(true);
    expect(matchesSettingQuery(restore, 'RESTORE_LAST')).toBe(true);
    expect(filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, 'no-such-setting').every((g) => g.items.length === 0)).toBe(true);
  });

  it('设置面板：输入关键词过滤并保留分类；无结果提示；清空恢复全部分类', async () => {
    const { wrapper } = await mountOpenPanel();
    expect(wrapper.findAll('[data-testid^="settings-group-"]')).toHaveLength(9);
    const input = wrapper.get('[data-testid="settings-search"]');
    await input.setValue('图谱');
    expect(wrapper.findAll('[data-testid^="settings-group-"]').map((g) => g.attributes('data-testid'))).toEqual(['settings-group-图谱']);
    expect(wrapper.find('[data-testid="setting-graph.hops"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="setting-appearance.theme"]').exists()).toBe(false);
    await input.setValue('APPEARANCE.THEME');
    expect(wrapper.get('[data-testid="settings-group-外观"]').text()).toContain('外观');
    expect(wrapper.find('[data-testid="setting-appearance.theme"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="settings-group-"]')).toHaveLength(1);
    await input.setValue('绝对不存在的关键词xyz');
    expect(wrapper.find('[data-testid="settings-search-empty"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="settings-group-"]')).toHaveLength(0);
    await wrapper.get('[data-testid="settings-search-clear"]').trigger('click');
    expect((wrapper.get('[data-testid="settings-search"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.findAll('[data-testid^="settings-group-"]')).toHaveLength(9);
    expect(wrapper.find('[data-testid="settings-search-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('设置面板：搜索「恢复」定位到启动恢复开关，且该行不再标「未接入」', async () => {
    const { wrapper } = await mountOpenPanel();
    await wrapper.get('[data-testid="settings-search"]').setValue('恢复');
    expect(wrapper.find('[data-testid="setting-vault.restore_last"]').exists()).toBe(true);
    const row = wrapper.get('[data-testid="setting-vault.restore_last"]');
    expect(row.text()).not.toContain('未接入');
    expect(row.text()).toContain('下次启动生效');
    wrapper.unmount();
  });
});

describe('FR-SET-06 恢复默认（P1-01）', () => {
  it('store：单项恢复默认覆盖全部全局已接入项，并即时生效 + 写回偏好', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    const written: boolean[] = [];
    store.configureVaultScope({ read: async () => store.showHidden, write: async (value) => { written.push(value); } });
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125); store.setAutosaveDelay(2500);
    store.setGraphHops(5); store.setGraphThreshold(999); store.setGraphColorBy('tag');
    store.setGraphShowOrphans(false); store.setGraphShowDangling(true);
    store.setTrashExpireDays(7); store.setTrashAutoExpire(false); store.setRestoreLast(false);
    await store.setShowHidden(true);
    vi.mocked(schedulePreferenceSet).mockClear();

    await store.restoreDefault('theme');
    expect(store.theme).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'appearance.theme': 'system' });
    await store.restoreDefault('editorFontSize');
    expect(store.fontSize).toBe(16);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('16px');
    await store.restoreDefault('zoomPercent');
    expect(store.zoom).toBe(100);
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1');
    await store.restoreDefault('autosaveDelayMs');
    expect(store.autosaveDelayMs).toBe(1000);
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'editor.autosaveDelayMs': 1000 });
    await store.restoreDefault('graphHops');
    expect(store.graphHops).toBe(2);
    await store.restoreDefault('graphThreshold');
    expect(store.graphThreshold).toBe(3000);
    await store.restoreDefault('graphColorBy');
    expect(store.graphColorBy).toBe('folder');
    await store.restoreDefault('graphShowOrphans');
    expect(store.graphShowOrphans).toBe(true);
    await store.restoreDefault('graphShowDangling');
    expect(store.graphShowDangling).toBe(false);
    await store.restoreDefault('trashExpireDays');
    expect(store.trashExpireDays).toBe(30);
    await store.restoreDefault('trashAutoExpire');
    expect(store.trashAutoExpire).toBe(true);
    await store.restoreDefault('restoreLast');
    expect(store.restoreLast).toBe(true);
    expect(schedulePreferenceSet).toHaveBeenCalledWith({ 'vault.restore_last': true });
    await store.restoreDefault('showHidden');
    expect(store.showHidden).toBe(false);
    expect(written).toEqual([true, false]);
  });

  it('store：全部恢复默认一次批量落盘、外观即时生效、Vault 级隐藏文件同步恢复；无关偏好不写', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    const written: boolean[] = [];
    store.configureVaultScope({ read: async () => store.showHidden, write: async (value) => { written.push(value); } });
    const current = ref(2500);
    const autosaveWrites: number[] = [];
    store.configureAutosave({ get: () => current.value, set: (ms) => { current.value = ms; autosaveWrites.push(ms); } });
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125);
    store.setGraphHops(5); store.setGraphThreshold(999); store.setGraphColorBy('tag');
    store.setGraphShowOrphans(false); store.setGraphShowDangling(true);
    store.setTrashExpireDays(7); store.setTrashAutoExpire(false); store.setRestoreLast(false);
    await store.setShowHidden(true);
    vi.mocked(schedulePreferenceSet).mockClear();

    await store.restoreAllDefaults();

    expect(store.theme).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(store.fontSize).toBe(16);
    expect(store.zoom).toBe(100);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('16px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1');
    expect(autosaveWrites).toEqual([1000]);
    expect(store.autosaveDelayMs).toBe(1000);
    expect(store.graphHops).toBe(2);
    expect(store.graphThreshold).toBe(3000);
    expect(store.graphColorBy).toBe('folder');
    expect(store.graphShowOrphans).toBe(true);
    expect(store.graphShowDangling).toBe(false);
    expect(store.trashExpireDays).toBe(30);
    expect(store.trashAutoExpire).toBe(true);
    expect(store.restoreLast).toBe(true);
    expect(store.showHidden).toBe(false);
    expect(written).toEqual([true, false]);
    expect(schedulePreferenceSet).toHaveBeenCalledTimes(1);
    const batch = vi.mocked(schedulePreferenceSet).mock.calls[0]![0] as Record<string, unknown>;
    expect(batch).toEqual(TRANSFER_DEFAULTS);
    expect(Object.keys(batch).sort()).toEqual([...TRANSFER_SETTING_KEYS].sort());
    expect(batch).not.toHaveProperty('palette.recent');
    expect(batch).not.toHaveProperty('files.attachmentDir');
    expect(batch['editor.autosaveDelayMs']).toBe(1000);
  });
});

describe('FR-SET-06 设置面板：单项与全部恢复默认（二次确认）', () => {
  it('单项「恢复默认」只作用于该项；未接入项与只读项没有恢复按钮', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125); store.setAutosaveDelay(2500);
    store.setGraphHops(5); store.setTrashExpireDays(7);
    await wrapper.vm.$nextTick();
    vi.mocked(schedulePreferenceSet).mockClear();

    expect(wrapper.find('[data-testid="setting-restore-editor.defaultMode"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="setting-editor.defaultMode"]').text()).toContain('未接入');
    expect(wrapper.find('[data-testid="setting-restore-about.version"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="setting-restore-graph.hops"]').exists()).toBe(true);

    await wrapper.get('[data-testid="setting-restore-appearance.theme"]').trigger('click');
    await flushPromises();
    expect(store.theme).toBe('system');
    expect(store.fontSize, '只恢复当前项，别的设置不变').toBe(20);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'appearance.theme': 'system' });
    expect(wrapper.get('[data-testid="settings-action-notice"]').text()).toContain('主题');

    await wrapper.get('[data-testid="setting-restore-appearance.editorFontSize"]').trigger('click');
    await flushPromises();
    expect(store.fontSize).toBe(16);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('16px');
    expect(store.zoom).toBe(125);

    await wrapper.get('[data-testid="setting-restore-trash.expireDays"]').trigger('click');
    await flushPromises();
    expect(store.trashExpireDays).toBe(30);
    expect(store.graphHops).toBe(5);
    wrapper.unmount();
  });

  it('附件策略/目录单项恢复默认走 vault_state（保持当前 Vault，不写 preference）', async () => {
    vi.mocked(vaultStateGet).mockResolvedValueOnce({ values: { 'files.attachmentPolicy': 'vaultRoot', 'files.attachmentDir': 'assets' } });
    const { wrapper } = await mountOpenPanel();
    expect((wrapper.get('[data-testid="settings-attachment-policy"]').element as HTMLSelectElement).value).toBe('vaultRoot');
    expect((wrapper.get('[data-testid="settings-attachment-dir"]').element as HTMLInputElement).value).toBe('assets');
    vi.mocked(vaultStateSet).mockClear();
    vi.mocked(schedulePreferenceSet).mockClear();

    await wrapper.get('[data-testid="setting-restore-files.attachmentPolicy"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-testid="settings-attachment-policy"]').element as HTMLSelectElement).value).toBe('sameDir');
    expect(vi.mocked(vaultStateSet)).toHaveBeenCalledWith({ 'files.attachmentPolicy': 'sameDir', 'files.attachmentDir': 'assets' });

    vi.mocked(vaultStateSet).mockClear();
    await wrapper.get('[data-testid="setting-restore-files.attachmentDir"]').trigger('click');
    await flushPromises();
    expect((wrapper.get('[data-testid="settings-attachment-dir"]').element as HTMLInputElement).value).toBe('attachments');
    expect(vi.mocked(vaultStateSet)).toHaveBeenCalledWith({ 'files.attachmentPolicy': 'sameDir', 'files.attachmentDir': 'attachments' });
    expect(vi.mocked(schedulePreferenceSet), 'Vault 级设置不得走全局偏好').not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('「全部恢复默认」取消：不改任何设置、不落盘、不写 vault_state', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125); store.setTrashExpireDays(7);
    await wrapper.vm.$nextTick();
    vi.mocked(schedulePreferenceSet).mockClear();
    vi.mocked(vaultStateSet).mockClear();
    expect(wrapper.find('[data-testid="settings-reset-all-confirm"]').exists()).toBe(false);
    await wrapper.get('[data-testid="settings-reset-all"]').trigger('click');
    expect(wrapper.find('[data-testid="settings-reset-all-confirm"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="settings-reset-all-confirm"]').text()).toContain('未接入');
    await wrapper.get('[data-testid="settings-reset-all-cancel"]').trigger('click');
    expect(wrapper.find('[data-testid="settings-reset-all-confirm"]').exists()).toBe(false);
    expect(store.theme).toBe('dark');
    expect(store.fontSize).toBe(20);
    expect(store.zoom).toBe(125);
    expect(store.trashExpireDays).toBe(7);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(vi.mocked(schedulePreferenceSet)).not.toHaveBeenCalled();
    expect(vi.mocked(vaultStateSet)).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('「全部恢复默认」二次确认：恢复所有已接入项、即时生效并持久化；未接入项/无关偏好不动', async () => {
    vi.mocked(vaultStateGet).mockResolvedValueOnce({ values: { 'files.attachmentPolicy': 'vaultRoot', 'files.attachmentDir': 'assets' } });
    const { store, wrapper } = await mountOpenPanel();
    const written: boolean[] = [];
    store.configureVaultScope({ read: async () => store.showHidden, write: async (value) => { written.push(value); } });
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125); store.setAutosaveDelay(2500);
    store.setGraphHops(5); store.setGraphThreshold(999); store.setGraphColorBy('tag');
    store.setGraphShowOrphans(false); store.setGraphShowDangling(true);
    store.setTrashExpireDays(7); store.setTrashAutoExpire(false); store.setRestoreLast(false);
    await store.setShowHidden(true);
    vi.mocked(schedulePreferenceSet).mockClear();
    vi.mocked(vaultStateSet).mockClear();

    await wrapper.get('[data-testid="settings-reset-all"]').trigger('click');
    await wrapper.get('[data-testid="settings-reset-all-yes"]').trigger('click');
    await flushPromises();

    expect(store.theme).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(store.fontSize).toBe(16);
    expect(store.zoom).toBe(100);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('16px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1');
    expect(store.autosaveDelayMs).toBe(1000);
    expect(store.graphHops).toBe(2);
    expect(store.graphThreshold).toBe(3000);
    expect(store.graphColorBy).toBe('folder');
    expect(store.graphShowOrphans).toBe(true);
    expect(store.graphShowDangling).toBe(false);
    expect(store.trashExpireDays).toBe(30);
    expect(store.trashAutoExpire).toBe(true);
    expect(store.restoreLast).toBe(true);
    expect(store.showHidden).toBe(false);
    expect(written).toEqual([true, false]);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith(TRANSFER_DEFAULTS);
    expect((wrapper.get('[data-testid="settings-theme"]').element as HTMLSelectElement).value).toBe('system');
    expect((wrapper.get('[data-testid="settings-font-size"]').element as HTMLInputElement).value).toBe('16');
    expect((wrapper.get('[data-testid="settings-restore-last"]').element as HTMLInputElement).checked).toBe(true);
    expect((wrapper.get('[data-testid="settings-attachment-policy"]').element as HTMLSelectElement).value).toBe('sameDir');
    expect((wrapper.get('[data-testid="settings-attachment-dir"]').element as HTMLInputElement).value).toBe('attachments');
    expect(vi.mocked(vaultStateSet)).toHaveBeenCalledWith({ 'files.attachmentPolicy': 'sameDir', 'files.attachmentDir': 'attachments' });
    expect(wrapper.find('[data-testid="settings-reset-all-confirm"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="settings-action-notice"]').text()).toContain('恢复为默认值');
    expect(wrapper.find('[data-testid="settings-action-error"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('FR-SET-08 导出/导入设置 JSON（P1-01）', () => {
  it('白名单：导出只含可迁移的全局设置键，不含无关偏好与 Vault 级设置', () => {
    expect([...TRANSFER_SETTING_KEYS]).toEqual([
      'editor.autosaveDelayMs', 'appearance.theme', 'appearance.editorFontSize', 'appearance.zoomPercent',
      'vault.restore_last', 'graph.hops', 'graph.nodeThreshold', 'graph.colorBy', 'graph.showOrphans',
      'graph.showDangling', 'trash.expireDays', 'trash.autoExpire',
    ]);
    expect(TRANSFER_DEFAULTS).toEqual({
      'editor.autosaveDelayMs': 1000, 'appearance.theme': 'system', 'appearance.editorFontSize': 16,
      'appearance.zoomPercent': 100, 'vault.restore_last': true, 'graph.hops': 2,
      'graph.nodeThreshold': 3000, 'graph.colorBy': 'folder', 'graph.showOrphans': true,
      'graph.showDangling': false, 'trash.expireDays': 30, 'trash.autoExpire': true,
    });
    const raw = {
      ...TRANSFER_DEFAULTS,
      'appearance.theme': 'dark',
      'palette.recent': ['palette.settings'],
      'vault.last_opened': 3,
      'files.attachmentDir': 'assets',
      'ui.showHiddenFiles': true,
      'search.history': ['secret query'],
    } as unknown as Parameters<typeof buildSettingsExport>[0];
    const exported = buildSettingsExport(raw, '2026-12-30T12:00:00.000Z');
    expect(exported.format).toBe('knowlpad-settings');
    expect(exported.version).toBe(1);
    expect(exported.exportedAt).toBe('2026-12-30T12:00:00.000Z');
    expect(Object.keys(exported.settings).sort()).toEqual([...TRANSFER_SETTING_KEYS].sort());
    expect(exported.settings['appearance.theme']).toBe('dark');
    for (const forbidden of ['palette.recent', 'vault.last_opened', 'files.attachmentDir', 'ui.showHiddenFiles', 'search.history']) {
      expect(exported.settings).not.toHaveProperty(forbidden);
    }
    expect(pickTransferValues(raw)).toEqual(exported.settings);
    const text = serializeSettingsExport(exported);
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text) as unknown).toEqual(exported);
  });

  it('导出文件名带本地时间戳', () => {
    expect(settingsExportFileName(new Date(2026, 11, 30, 21, 5, 30))).toBe('knowl-pad-settings-20261230-210530.json');
    // jsdom 没有 URL.createObjectURL：下载辅助必须明确返回 false（界面据此回退到可复制文本，不静默）
    expect(triggerJsonDownload('knowl-pad-settings.json', '{}')).toBe(false);
  });

  it('parseSettingsImport：合法完整/部分导出通过；非法 JSON/格式/版本/白名单/类型整份拒绝', () => {
    const valid = buildSettingsExport({ ...TRANSFER_DEFAULTS, 'appearance.theme': 'dark', 'graph.hops': 4 }, '2026-12-30T12:00:00.000Z');
    const parsed = parseSettingsImport(serializeSettingsExport(valid));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.keys).toEqual([...TRANSFER_SETTING_KEYS]);
      expect(parsed.values['appearance.theme']).toBe('dark');
      expect(parsed.values['graph.hops']).toBe(4);
    }
    const partial = parseSettingsImport(JSON.stringify({ format: 'knowlpad-settings', version: 1, settings: { 'appearance.theme': 'light', 'vault.restore_last': false } }));
    expect(partial).toEqual({ ok: true, values: { 'appearance.theme': 'light', 'vault.restore_last': false }, keys: ['appearance.theme', 'vault.restore_last'] });

    const envelope = (settings: unknown): string => JSON.stringify({ format: 'knowlpad-settings', version: 1, settings });
    const withExtraTop = JSON.stringify({ ...(JSON.parse(envelope({ 'appearance.theme': 'dark' })) as Record<string, unknown>), extra: 1 });
    const invalid: [string, string][] = [
      ['not json', 'JSON'],
      ['[]', '对象'],
      ['null', '对象'],
      [JSON.stringify({ format: 'other', version: 1, settings: {} }), 'format'],
      [JSON.stringify({ format: 'knowlpad-settings', version: 2, settings: {} }), '版本'],
      [JSON.stringify({ format: 'knowlpad-settings', version: 1 }), 'settings'],
      [envelope([]), 'settings'],
      [envelope({}), '没有任何'],
      [withExtraTop, '顶层字段'],
      [envelope({ 'palette.recent': ['x'] }), 'palette.recent'],
      [envelope({ 'files.attachmentDir': 'assets' }), 'files.attachmentDir'],
      [envelope({ 'ui.showHiddenFiles': true }), 'ui.showHiddenFiles'],
      [envelope({ 'appearance.theme': 'blue' }), 'appearance.theme'],
      [envelope({ 'appearance.editorFontSize': '18' }), 'appearance.editorFontSize'],
      [envelope({ 'appearance.editorFontSize': 99 }), 'appearance.editorFontSize'],
      [envelope({ 'appearance.zoomPercent': 70 }), 'appearance.zoomPercent'],
      [envelope({ 'editor.autosaveDelayMs': 100 }), 'editor.autosaveDelayMs'],
      [envelope({ 'graph.hops': 0 }), 'graph.hops'],
      [envelope({ 'graph.nodeThreshold': 0 }), 'graph.nodeThreshold'],
      [envelope({ 'graph.colorBy': 'size' }), 'graph.colorBy'],
      [envelope({ 'graph.showOrphans': 'true' }), 'graph.showOrphans'],
      [envelope({ 'trash.expireDays': 0 }), 'trash.expireDays'],
      [envelope({ 'trash.autoExpire': 1 }), 'trash.autoExpire'],
      [envelope({ 'vault.restore_last': 'false' }), 'vault.restore_last'],
    ];
    for (const [text, expected] of invalid) {
      const result = parseSettingsImport(text);
      expect(result.ok, `应拒绝：${text.slice(0, 80)}`).toBe(false);
      if (!result.ok) expect(result.error).toContain(expected);
    }
  });
});

describe('FR-SET-08 设置面板：导出 / 导入交互', () => {
  it('导出当前设置快照为 JSON（仅白名单键）；jsdom 无 Blob 下载能力时展示可复制文本', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('dark'); store.setFontSize(20); store.setZoom(125); store.setRestoreLast(false);
    store.setGraphHops(4); store.setTrashExpireDays(7);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="settings-export-json"]').exists()).toBe(false);
    await wrapper.get('[data-testid="settings-export"]').trigger('click');
    await flushPromises();
    const area = wrapper.get('[data-testid="settings-export-json"]');
    const exported = JSON.parse((area.element as HTMLTextAreaElement).value) as {
      format: string; version: number; settings: Record<string, unknown>;
    };
    expect(exported.format).toBe('knowlpad-settings');
    expect(exported.version).toBe(1);
    expect(Object.keys(exported.settings).sort()).toEqual([...TRANSFER_SETTING_KEYS].sort());
    expect(exported.settings['appearance.theme']).toBe('dark');
    expect(exported.settings['appearance.editorFontSize']).toBe(20);
    expect(exported.settings['appearance.zoomPercent']).toBe(125);
    expect(exported.settings['vault.restore_last']).toBe(false);
    expect(exported.settings['graph.hops']).toBe(4);
    expect(exported.settings['trash.expireDays']).toBe(7);
    expect(exported.settings).not.toHaveProperty('palette.recent');
    expect(exported.settings).not.toHaveProperty('files.attachmentDir');
    expect(exported.settings).not.toHaveProperty('ui.showHiddenFiles');
    expect(wrapper.get('[data-testid="settings-transfer-message"]').text()).toContain('已生成设置 JSON');
    // 无剪贴板环境：复制必须给出可见失败提示（不静默）
    await wrapper.get('[data-testid="settings-export-copy"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-import-error"]').text()).toContain('不支持一键复制');
    wrapper.unmount();
  });

  it('有 URL.createObjectURL 时触发 Blob 下载并释放 URL', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('dark');
    await wrapper.vm.$nextTick();
    const create = vi.fn(() => 'blob:settings');
    const revoke = vi.fn();
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const hadRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { value: create, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revoke, configurable: true, writable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      await wrapper.get('[data-testid="settings-export"]').trigger('click');
      await flushPromises();
      expect(create).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(wrapper.get('[data-testid="settings-transfer-message"]').text()).toContain('已导出设置 JSON');
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      expect(revoke).toHaveBeenCalledWith('blob:settings');
    } finally {
      clickSpy.mockRestore();
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate); else Reflect.deleteProperty(URL, 'createObjectURL');
      if (hadRevoke) Object.defineProperty(URL, 'revokeObjectURL', hadRevoke); else Reflect.deleteProperty(URL, 'revokeObjectURL');
      wrapper.unmount();
    }
  });

  it('粘贴 JSON 文本导入 → 校验后应用到 store、即时生效并持久化', async () => {
    const { store, wrapper } = await mountOpenPanel();
    vi.mocked(schedulePreferenceSet).mockClear();
    const payload = {
      format: 'knowlpad-settings', version: 1,
      settings: {
        'appearance.theme': 'dark', 'appearance.editorFontSize': 20, 'appearance.zoomPercent': 120,
        'editor.autosaveDelayMs': 1500, 'vault.restore_last': false, 'graph.hops': 4,
        'graph.nodeThreshold': 5000, 'graph.colorBy': 'tag', 'graph.showOrphans': false,
        'graph.showDangling': true, 'trash.expireDays': 7, 'trash.autoExpire': false,
      },
    };
    await wrapper.get('[data-testid="settings-import-text"]').setValue(JSON.stringify(payload));
    await wrapper.get('[data-testid="settings-import-apply"]').trigger('click');
    await flushPromises();

    expect(store.theme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(store.fontSize).toBe(20);
    expect(store.zoom).toBe(120);
    expect(document.documentElement.style.getPropertyValue('--kp-editor-font-size')).toBe('20px');
    expect(document.documentElement.style.getPropertyValue('--kp-zoom')).toBe('1.2');
    expect(store.autosaveDelayMs).toBe(1500);
    expect(store.restoreLast).toBe(false);
    expect(store.graphHops).toBe(4);
    expect(store.graphThreshold).toBe(5000);
    expect(store.graphColorBy).toBe('tag');
    expect(store.graphShowOrphans).toBe(false);
    expect(store.graphShowDangling).toBe(true);
    expect(store.trashExpireDays).toBe(7);
    expect(store.trashAutoExpire).toBe(false);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'appearance.theme': 'dark' });
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'vault.restore_last': false });
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'trash.autoExpire': false });
    expect(wrapper.get('[data-testid="settings-transfer-message"]').text()).toContain('导入 12 项设置');
    expect(wrapper.find('[data-testid="settings-import-error"]').exists()).toBe(false);
    expect((wrapper.get('[data-testid="settings-restore-last"]').element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it('部分导入只应用出现的键，其余保持现值', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('light'); store.setGraphHops(4);
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="settings-import-text"]').setValue(JSON.stringify({
      format: 'knowlpad-settings', version: 1, settings: { 'graph.hops': 5 },
    }));
    await wrapper.get('[data-testid="settings-import-apply"]').trigger('click');
    await flushPromises();
    expect(store.graphHops).toBe(5);
    expect(store.theme, '未出现在导入文件中的键保持现值').toBe('light');
    expect(store.trashExpireDays).toBe(30);
    expect(wrapper.get('[data-testid="settings-transfer-message"]').text()).toContain('导入 1 项设置');
    wrapper.unmount();
  });

  it('非法导入（坏 JSON / 未知键 / 类型错误）可见报错且不改 store、不落盘', async () => {
    const { store, wrapper } = await mountOpenPanel();
    store.setTheme('light');
    const before = store.exportSettings().settings;
    vi.mocked(schedulePreferenceSet).mockClear();
    const textarea = wrapper.get('[data-testid="settings-import-text"]');
    const apply = wrapper.get('[data-testid="settings-import-apply"]');

    await textarea.setValue('{ not json');
    await apply.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-import-error"]').text()).toContain('JSON');

    await textarea.setValue(JSON.stringify({ format: 'knowlpad-settings', version: 1, settings: { 'palette.recent': ['x'] } }));
    await apply.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-import-error"]').text()).toContain('palette.recent');

    await textarea.setValue(JSON.stringify({ format: 'knowlpad-settings', version: 1, settings: { 'appearance.editorFontSize': 99 } }));
    await apply.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-import-error"]').text()).toContain('appearance.editorFontSize');

    expect(store.exportSettings().settings).toEqual(before);
    expect(store.theme).toBe('light');
    expect(vi.mocked(schedulePreferenceSet)).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('选择 JSON 文件导入（input file）成功应用并提示', async () => {
    const { store, wrapper } = await mountOpenPanel();
    const payload = JSON.stringify({ format: 'knowlpad-settings', version: 1, settings: { 'appearance.theme': 'dark', 'graph.hops': 3 } });
    const file = new File([payload], 'settings.json', { type: 'application/json' });
    const input = wrapper.get('[data-testid="settings-import-file"]');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
    await flushPromises();
    await vi.waitFor(() => { expect(store.theme).toBe('dark'); });
    expect(store.graphHops).toBe(3);
    expect(wrapper.get('[data-testid="settings-transfer-message"]').text()).toContain('已从文件导入 2 项设置');
    wrapper.unmount();
  });
});

describe('FR-VAULT-06 启动时恢复上次知识库开关（P1-03）', () => {
  it('catalog 项为已接入（非占位）：默认开、全局作用域、标注下次启动生效、键名与后端一致', () => {
    const item = SETTING_ITEMS.find((i) => i.id === 'vault.restore_last');
    expect(item).toBeDefined();
    expect(item!.label).toBe('启动时恢复上次知识库');
    expect(item!.defaultText).toBe('开');
    expect(item!.scope).toBe('global');
    expect(item!.wired).toBe('restoreLast');
    expect(item!.hint).toBe('下次启动生效');
    expect(PREF_RESTORE_LAST).toBe('vault.restore_last');
    expect(DEFAULT_RESTORE_LAST).toBe(true);
  });

  it('默认 true；后端键读回 false 时启动后为关；非法值按宽松口径回落开启', async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    expect(store.restoreLast).toBe(true);
    expect(normalizeRestoreLast(undefined)).toBe(true);
    expect(normalizeRestoreLast('nonsense')).toBe(true);
    expect(normalizeRestoreLast(false)).toBe(false);
    expect(normalizeRestoreLast('false')).toBe(false);
    expect(normalizeRestoreLast('0')).toBe(false);
    expect(normalizeRestoreLast(true)).toBe(true);

    vi.mocked(preferenceGet).mockImplementation(async (keys: string[] = []) => ({
      values: Object.fromEntries(keys.map((key) => [key, ({ 'vault.restore_last': false } as Record<string, unknown>)[key]])),
    }));
    setActivePinia(createPinia());
    const store2 = useSettingsStore();
    await store2.init();
    expect(store2.restoreLast, '库里存 false ⇒ 启动后开关为关').toBe(false);
    expect(store2.theme, '未存的主题取默认').toBe('system');
  });

  it('设置面板真控件：默认勾选；关闭/开启即时写回 vault.restore_last，不显示「未接入」', async () => {
    const { store, wrapper } = await mountOpenPanel();
    const row = wrapper.get('[data-testid="setting-vault.restore_last"]');
    expect(row.text()).not.toContain('未接入');
    expect(row.text()).toContain('下次启动生效');
    const box = wrapper.get('[data-testid="settings-restore-last"]');
    expect((box.element as HTMLInputElement).checked).toBe(true);
    expect(store.restoreLast).toBe(true);
    vi.mocked(schedulePreferenceSet).mockClear();
    await box.setValue(false);
    await box.trigger('change');
    expect(store.restoreLast).toBe(false);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'vault.restore_last': false });
    await box.setValue(true);
    await box.trigger('change');
    expect(store.restoreLast).toBe(true);
    expect(vi.mocked(schedulePreferenceSet)).toHaveBeenCalledWith({ 'vault.restore_last': true });
    wrapper.unmount();
  });
});

describe('FR-SIG-04 本地数据警示与清空（P0-10）', () => {
  it('设置面板：显示回收站/备份/合计准确计数；警示写明删除 .knowlpad 会永久丢失且不可恢复', async () => {
    internalData.preview.mockResolvedValueOnce({ trashItems: 3, backupEntries: 2, totalEntries: 5 });
    const { wrapper } = await mountOpenPanel();
    expect(wrapper.get('[data-testid="settings-local-data"]').text()).toContain('本地数据');
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：3 项');
    expect(wrapper.get('[data-testid="local-data-backup"]').text()).toBe('备份条目：2 项');
    expect(wrapper.get('[data-testid="local-data-total"]').text()).toBe('合计待删：5 项');
    const warning = wrapper.get('[data-testid="local-data-warning"]').text();
    expect(warning).toContain('.knowlpad');
    expect(warning).toContain('回收站');
    expect(warning).toContain('备份');
    expect(warning).toContain('永久丢失');
    expect(warning).toContain('不可恢复');
    expect(warning, '警示正文含回收站计数').toContain('回收站 3 项');
    expect(warning, '警示正文含备份计数').toContain('备份 2 项');
    expect(warning).toContain('合计 5 项');
    expect(internalDataPreview).toHaveBeenCalledTimes(1);
    expect(internalDataReset, '未确认前绝不调用删除命令').not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="local-data-confirm"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('点击「删除本地数据并重建」只打开二次确认（展示待删计数）；取消不调用 reset、不删除', async () => {
    internalData.preview.mockResolvedValueOnce({ trashItems: 3, backupEntries: 2, totalEntries: 5 });
    const { wrapper } = await mountOpenPanel();
    expect(wrapper.find('[data-testid="local-data-confirm"]').exists()).toBe(false);
    await wrapper.get('[data-testid="local-data-reset-open"]').trigger('click');
    const confirm = wrapper.get('[data-testid="local-data-confirm"]');
    expect(confirm.text()).toContain('二次确认');
    expect(confirm.text()).toContain('.knowlpad');
    expect(wrapper.get('[data-testid="local-data-confirm-trash"]').text()).toBe('3');
    expect(wrapper.get('[data-testid="local-data-confirm-backup"]').text()).toBe('2');
    expect(wrapper.get('[data-testid="local-data-confirm-total"]').text()).toBe('5');
    expect(wrapper.get('[data-testid="local-data-reset-confirm"]').text()).toContain('确认删除并重建');
    expect(internalDataReset).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="local-data-reset-cancel"]').trigger('click');
    expect(wrapper.find('[data-testid="local-data-confirm"]').exists()).toBe(false);
    expect(internalDataReset).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：3 项');
    wrapper.unmount();
  });

  it('确认后调用 internal_data_reset，更新 vault store、刷新计数并提示成功（事件通知布局层）', async () => {
    internalData.preview
      .mockResolvedValueOnce({ trashItems: 3, backupEntries: 2, totalEntries: 5 })
      .mockResolvedValueOnce({ trashItems: 0, backupEntries: 0, totalEntries: 0 });
    const { vault, wrapper } = await mountOpenPanel();
    const events: unknown[] = [];
    const listener = (event: Event): void => { events.push((event as CustomEvent).detail); };
    window.addEventListener(INTERNAL_DATA_RESET_EVENT, listener);
    const old = vault.current;
    await wrapper.get('[data-testid="local-data-reset-open"]').trigger('click');
    await wrapper.get('[data-testid="local-data-reset-confirm"]').trigger('click');
    await flushPromises();
    window.removeEventListener(INTERNAL_DATA_RESET_EVENT, listener);

    expect(internalDataReset).toHaveBeenCalledTimes(1);
    expect(internalDataPreview).toHaveBeenCalledTimes(2);
    expect(vault.current).toEqual({ root: 'C:/vault-reset', displayName: 'vault-reset', vaultId: 7, caseInsensitiveFs: true });
    expect(vault.current).not.toBe(old);
    expect(vi.mocked(vaultList)).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="local-data-confirm"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="local-data-reset-success"]').text()).toContain('已删除并重建本地数据');
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：0 项');
    expect(wrapper.get('[data-testid="local-data-backup"]').text()).toBe('备份条目：0 项');
    expect(wrapper.get('[data-testid="local-data-total"]').text()).toBe('合计待删：0 项');
    expect(events).toEqual([{ root: 'C:/vault-reset', displayName: 'vault-reset', vaultId: 7, caseInsensitiveFs: true }]);
    expect(wrapper.find('[data-testid="local-data-reset-error"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('回收站与备份为空（SJ-03 空前提）：仍显示警示与 0 计数，确认流程可用', async () => {
    const { wrapper } = await mountOpenPanel();
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：0 项');
    expect(wrapper.get('[data-testid="local-data-backup"]').text()).toBe('备份条目：0 项');
    expect(wrapper.get('[data-testid="local-data-warning"]').text()).toContain('永久丢失');
    await wrapper.get('[data-testid="local-data-reset-open"]').trigger('click');
    expect(wrapper.get('[data-testid="local-data-confirm-total"]').text()).toBe('0');
    await wrapper.get('[data-testid="local-data-reset-confirm"]').trigger('click');
    await flushPromises();
    expect(internalDataReset).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="local-data-reset-success"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('删除失败：可见错误并保留确认框可重试，计数不变；不误报成功', async () => {
    internalData.preview.mockResolvedValueOnce({ trashItems: 1, backupEntries: 1, totalEntries: 2 });
    internalData.reset.mockRejectedValueOnce(new Error('文件被占用'));
    const { wrapper } = await mountOpenPanel();
    await wrapper.get('[data-testid="local-data-reset-open"]').trigger('click');
    await wrapper.get('[data-testid="local-data-reset-confirm"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="local-data-reset-error"]').text()).toContain('文件被占用');
    expect(wrapper.find('[data-testid="local-data-reset-success"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="local-data-confirm"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：1 项');
    expect(wrapper.get('[data-testid="local-data-reset-confirm"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('预览失败：可见错误、删除按钮禁用；刷新计数成功后恢复可用', async () => {
    internalData.preview
      .mockRejectedValueOnce(new Error('统计不可用'))
      .mockResolvedValueOnce({ trashItems: 4, backupEntries: 1, totalEntries: 5 });
    const { wrapper } = await mountOpenPanel();
    expect(wrapper.get('[data-testid="local-data-error"]').text()).toContain('统计不可用');
    expect(wrapper.get('[data-testid="local-data-reset-open"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-testid="local-data-trash"]').exists()).toBe(false);
    await wrapper.get('[data-testid="local-data-refresh"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="local-data-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="local-data-trash"]').text()).toBe('回收站条目：4 项');
    expect(wrapper.get('[data-testid="local-data-backup"]').text()).toBe('备份条目：1 项');
    expect(wrapper.get('[data-testid="local-data-total"]').text()).toBe('合计待删：5 项');
    expect(wrapper.get('[data-testid="local-data-reset-open"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});
