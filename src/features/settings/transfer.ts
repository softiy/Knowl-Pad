/**
 * 设置导出 / 导入（FR-SET-08；P1-01）与恢复默认的白名单（FR-SET-06）。
 *
 * 为什么单独成文件：白名单、类型校验与默认值是纯逻辑，必须能脱离组件直接单测。
 * 只迁移**已接入的全局设置**（preference）：主题 / 字号 / 缩放 / 自动保存 / 图谱 / 回收站 / 启动恢复；
 * 不含 Vault 级设置（vault_state：附件策略与目录、显示隐藏文件）与无关偏好（最近命令、搜索历史、上次 Vault 等）——
 * 前者跨 Vault 隔离、后者属运行痕迹，导出它们会在另一台设备上造成错误状态。
 */
import {
  DEFAULT_THEME, FONT_SIZE_MAX, FONT_SIZE_MIN, ZOOM_MAX, ZOOM_MIN, type ThemeMode,
} from '@core/theme';
import {
  AUTOSAVE_DEFAULT_MS, AUTOSAVE_MAX_MS, AUTOSAVE_MIN_MS,
} from '@features/editor/stores/editor_settings';
import {
  DEFAULT_GRAPH_HOPS, DEFAULT_GRAPH_THRESHOLD, MAX_GRAPH_HOPS, MAX_GRAPH_THRESHOLD, MIN_GRAPH_HOPS,
  MIN_GRAPH_THRESHOLD, type GraphColorBy,
} from '@features/graph/logic';
import { DEFAULT_TRASH_EXPIRE_DAYS, MAX_TRASH_EXPIRE_DAYS } from './trashPrefs';
import { DEFAULT_RESTORE_LAST } from './restoreLastPrefs';

export const SETTINGS_EXPORT_FORMAT = 'knowlpad-settings';
export const SETTINGS_EXPORT_VERSION = 1;
export const DEFAULT_FONT_SIZE = 16;
export const DEFAULT_ZOOM_PERCENT = 100;

export interface TransferSettingValues {
  'editor.autosaveDelayMs'?: number;
  'appearance.theme'?: ThemeMode;
  'appearance.editorFontSize'?: number;
  'appearance.zoomPercent'?: number;
  'vault.restore_last'?: boolean;
  'graph.hops'?: number;
  'graph.nodeThreshold'?: number;
  'graph.colorBy'?: GraphColorBy;
  'graph.showOrphans'?: boolean;
  'graph.showDangling'?: boolean;
  'trash.expireDays'?: number;
  'trash.autoExpire'?: boolean;
}
export type TransferSettingKey = keyof TransferSettingValues;

/** 与 catalog 顺序一致的导出白名单；默认值即「恢复默认」的唯一真源（FR-SET-06）。 */
export const TRANSFER_SETTING_KEYS: readonly TransferSettingKey[] = [
  'editor.autosaveDelayMs',
  'appearance.theme',
  'appearance.editorFontSize',
  'appearance.zoomPercent',
  'vault.restore_last',
  'graph.hops',
  'graph.nodeThreshold',
  'graph.colorBy',
  'graph.showOrphans',
  'graph.showDangling',
  'trash.expireDays',
  'trash.autoExpire',
];

export const TRANSFER_DEFAULTS: Required<TransferSettingValues> = {
  'editor.autosaveDelayMs': AUTOSAVE_DEFAULT_MS,
  'appearance.theme': DEFAULT_THEME,
  'appearance.editorFontSize': DEFAULT_FONT_SIZE,
  'appearance.zoomPercent': DEFAULT_ZOOM_PERCENT,
  'vault.restore_last': DEFAULT_RESTORE_LAST,
  'graph.hops': DEFAULT_GRAPH_HOPS,
  'graph.nodeThreshold': DEFAULT_GRAPH_THRESHOLD,
  'graph.colorBy': 'folder',
  'graph.showOrphans': true,
  'graph.showDangling': false,
  'trash.expireDays': DEFAULT_TRASH_EXPIRE_DAYS,
  'trash.autoExpire': true,
};

export interface SettingsExportFile {
  format: typeof SETTINGS_EXPORT_FORMAT;
  version: typeof SETTINGS_EXPORT_VERSION;
  exportedAt: string;
  settings: TransferSettingValues;
}

export type SettingsImportResult =
  | { ok: true; values: TransferSettingValues; keys: TransferSettingKey[] }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function intInRange(raw: unknown, min: number, max: number): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
}

function enumOf<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : null;
}

function boolOf(raw: unknown): boolean | null {
  return typeof raw === 'boolean' ? raw : null;
}

interface SettingRule {
  label: string;
  expected: string;
  parse: (raw: unknown) => unknown;
}

const RULES: Record<TransferSettingKey, SettingRule> = {
  'editor.autosaveDelayMs': {
    label: '自动保存防抖时长',
    expected: `整数 ${AUTOSAVE_MIN_MS}–${AUTOSAVE_MAX_MS}（毫秒）`,
    parse: (raw) => intInRange(raw, AUTOSAVE_MIN_MS, AUTOSAVE_MAX_MS),
  },
  'appearance.theme': {
    label: '主题',
    expected: 'system / light / dark',
    parse: (raw) => enumOf(raw, ['system', 'light', 'dark'] as const),
  },
  'appearance.editorFontSize': {
    label: '编辑器字号',
    expected: `整数 ${FONT_SIZE_MIN}–${FONT_SIZE_MAX}（px）`,
    parse: (raw) => intInRange(raw, FONT_SIZE_MIN, FONT_SIZE_MAX),
  },
  'appearance.zoomPercent': {
    label: '界面缩放',
    expected: `整数 ${ZOOM_MIN}–${ZOOM_MAX}（%）`,
    parse: (raw) => intInRange(raw, ZOOM_MIN, ZOOM_MAX),
  },
  'vault.restore_last': {
    label: '启动时恢复上次知识库',
    expected: '布尔值 true / false',
    parse: boolOf,
  },
  'graph.hops': {
    label: '局部图谱跳数',
    expected: `整数 ${MIN_GRAPH_HOPS}–${MAX_GRAPH_HOPS}`,
    parse: (raw) => intInRange(raw, MIN_GRAPH_HOPS, MAX_GRAPH_HOPS),
  },
  'graph.nodeThreshold': {
    label: '节点数降级阈值',
    expected: `整数 ${MIN_GRAPH_THRESHOLD}–${MAX_GRAPH_THRESHOLD}`,
    parse: (raw) => intInRange(raw, MIN_GRAPH_THRESHOLD, MAX_GRAPH_THRESHOLD),
  },
  'graph.colorBy': {
    label: '节点着色依据',
    expected: 'folder / tag / orphan',
    parse: (raw) => enumOf(raw, ['folder', 'tag', 'orphan'] as const),
  },
  'graph.showOrphans': { label: '显示孤立节点', expected: '布尔值 true / false', parse: boolOf },
  'graph.showDangling': { label: '显示悬空链接幽灵节点', expected: '布尔值 true / false', parse: boolOf },
  'trash.expireDays': {
    label: '自动过期天数',
    expected: `整数 1–${MAX_TRASH_EXPIRE_DAYS}`,
    parse: (raw) => intInRange(raw, 1, MAX_TRASH_EXPIRE_DAYS),
  },
  'trash.autoExpire': { label: '启用自动过期清理', expected: '布尔值 true / false', parse: boolOf },
};

const TOP_LEVEL_KEYS: readonly string[] = ['format', 'version', 'exportedAt', 'settings'];

/** 只保留白名单键（导出快照前过滤，防止把无关偏好带出）。 */
export function pickTransferValues(values: TransferSettingValues): TransferSettingValues {
  const picked: Record<string, unknown> = {};
  for (const key of TRANSFER_SETTING_KEYS) {
    const value = values[key];
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

export function buildSettingsExport(
  values: TransferSettingValues,
  exportedAt: string = new Date().toISOString(),
): SettingsExportFile {
  return {
    format: SETTINGS_EXPORT_FORMAT,
    version: SETTINGS_EXPORT_VERSION,
    exportedAt,
    settings: pickTransferValues(values),
  };
}

export function serializeSettingsExport(file: SettingsExportFile): string {
  return JSON.stringify(file, null, 2) + '\n';
}

/** 解析并校验导入文本：对象 / 格式与版本 / 白名单 / 类型与范围，任一不合法即整份拒绝。 */
export function parseSettingsImport(text: string): SettingsImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (err) {
    return { ok: false, error: '不是有效的 JSON：' + (err instanceof Error ? err.message : String(err)) };
  }
  if (!isPlainObject(raw)) return { ok: false, error: '设置文件顶层必须是 JSON 对象。' };
  if (raw.format !== SETTINGS_EXPORT_FORMAT) {
    return { ok: false, error: `不是 Knowl Pad 设置导出文件：format 必须为 "${SETTINGS_EXPORT_FORMAT}"。` };
  }
  if (raw.version !== SETTINGS_EXPORT_VERSION) {
    return { ok: false, error: `不支持的设置文件版本：${String(raw.version)}（仅支持版本 ${SETTINGS_EXPORT_VERSION}）。` };
  }
  const extraTop = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.includes(key));
  if (extraTop.length > 0) {
    return { ok: false, error: `设置文件包含不支持的顶层字段：${extraTop.join('、')}。` };
  }
  if (!isPlainObject(raw.settings)) return { ok: false, error: '设置文件缺少 settings 对象。' };
  const entries = Object.entries(raw.settings);
  if (entries.length === 0) return { ok: false, error: '设置文件中没有任何可导入的设置项。' };
  const values: Record<string, unknown> = {};
  const keys: TransferSettingKey[] = [];
  for (const [key, value] of entries) {
    if (!Object.prototype.hasOwnProperty.call(RULES, key)) {
      return { ok: false, error: `设置文件包含不支持导入的项：${key}（仅允许已接入的全局设置）。` };
    }
    const settingKey = key as TransferSettingKey;
    const rule = RULES[settingKey];
    const parsed = rule.parse(value);
    if (parsed === null) {
      return { ok: false, error: `设置项「${rule.label}」（${settingKey}）的值非法：应为 ${rule.expected}。` };
    }
    values[settingKey] = parsed;
    keys.push(settingKey);
  }
  return { ok: true, values, keys };
}
