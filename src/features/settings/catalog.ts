/**
 * 设置项清单（**逐条抄 PRD §4.11.3**，不自行发明；FR-SET-01/02）。
 *
 * `wired` 表示是否真的接上行为：theme / autosaveDelayMs / editorFontSize / zoomPercent / showHidden /
 * 附件策略与目录 / 图谱 5 项 / 回收站 2 项 / FR-VAULT-06 的 restoreLast 已接入；其余只展示默认值并标注
 * 「默认值（未接入）」—— 不假装可调。
 * 分类：PRD FR-SET-01 列 8 类、§4.11.3 列 9 类（无「关于」）；实现为 9 类（含 FR-SET-01 要求的「关于」+ §4.11.3 的索引；
 * M6 D-56 删除隐私设置后不再有「隐私」分类），
 * 2026-12-16 收尾补「关于」并登记于 PRD D-52（不自行发明设置项语义，只补 FR-SET-01 明列的只读信息）。
 */
export type SettingScope = 'global' | 'vault';
/** 「关于」分类的只读信息项：值来自运行时 system_info / 固定声明，不是可调设置。 */
export type SettingInfo = 'version' | 'platform' | 'license' | 'update';

export interface SettingItem {
  id: string;
  category: string;
  label: string;
  defaultText: string;
  scope: SettingScope;
  wired?: 'theme' | 'autosaveDelayMs' | 'editorFontSize' | 'zoomPercent' | 'showHidden'
    | 'graphHops' | 'graphThreshold' | 'graphColorBy' | 'graphShowOrphans' | 'graphShowDangling'
    | 'attachmentPolicy' | 'attachmentDir' | 'trashExpireDays' | 'trashAutoExpire' | 'restoreLast';
  info?: SettingInfo;
  /** 生效时机提示（FR-SET-07：非即时项必须明示，如「下次启动生效」）。 */
  hint?: string;
}

/** 已接入设置项的行为标识（恢复默认与控件分发共用）。 */
export type WiredSettingId = NonNullable<SettingItem['wired']>;

export const SETTING_CATEGORIES: readonly string[] = [
  '编辑器', '外观', '文件与链接', '搜索', '图谱', '回收站', '更新', '索引', '关于',
];

export const SETTING_ITEMS: readonly SettingItem[] = [
  { id: 'editor.autosaveDelayMs', category: '编辑器', label: '自动保存防抖时长', defaultText: '1000ms', scope: 'global', wired: 'autosaveDelayMs' },
  { id: 'editor.defaultMode', category: '编辑器', label: '默认编辑模式（编辑/分屏/阅读）', defaultText: '分屏', scope: 'global' },
  { id: 'editor.lineNumbers', category: '编辑器', label: '显示行号', defaultText: '关', scope: 'global' },
  { id: 'editor.spellcheck', category: '编辑器', label: '拼写检查语言', defaultText: '跟随系统', scope: 'global' },
  { id: 'editor.hoverDelayMs', category: '编辑器', label: '悬停预览延迟', defaultText: '300ms', scope: 'global' },
  { id: 'editor.undoDepth', category: '编辑器', label: '撤销栈深度', defaultText: '500', scope: 'global' },

  { id: 'appearance.theme', category: '外观', label: '主题（深/浅/跟随系统）', defaultText: '跟随系统', scope: 'global', wired: 'theme' },
  { id: 'appearance.fontFamily', category: '外观', label: '编辑器字体族', defaultText: '系统等宽', scope: 'global' },
  { id: 'appearance.editorFontSize', category: '外观', label: '编辑器字号', defaultText: '16px', scope: 'global', wired: 'editorFontSize' },
  { id: 'appearance.lineHeight', category: '外观', label: '行高', defaultText: '1.6', scope: 'global' },
  { id: 'appearance.maxWidth', category: '外观', label: '编辑器最大行宽', defaultText: '720px', scope: 'global' },
  { id: 'appearance.zoomPercent', category: '外观', label: '界面缩放', defaultText: '100%', scope: 'global', wired: 'zoomPercent' },

  { id: 'files.newNoteLocation', category: '文件与链接', label: '默认新建位置', defaultText: 'Vault 根目录', scope: 'vault' },
  { id: 'files.attachmentPolicy', category: '文件与链接', label: '附件存储策略', defaultText: '与笔记同目录', scope: 'vault', wired: 'attachmentPolicy' },
  { id: 'files.attachmentDir', category: '文件与链接', label: '附件目录（根目录统一存放时使用）', defaultText: 'attachments', scope: 'vault', wired: 'attachmentDir' },
  { id: 'files.linkRewriteMode', category: '文件与链接', label: '链接改写模式（预览确认/自动）', defaultText: '预览确认', scope: 'vault' },
  { id: 'files.linkFormat', category: '文件与链接', label: '新建链接默认格式（最短路径/完整路径）', defaultText: '最短路径', scope: 'vault' },
  { id: 'files.showHidden', category: '文件与链接', label: '显示隐藏文件', defaultText: '关', scope: 'vault', wired: 'showHidden' },
  // FR-VAULT-06：后端既有 preference 键 vault.restore_last（默认开启）；改后下次启动生效。
  { id: 'vault.restore_last', category: '文件与链接', label: '启动时恢复上次知识库', defaultText: '开', scope: 'global', wired: 'restoreLast', hint: '下次启动生效' },

  { id: 'search.debounceMs', category: '搜索', label: '搜索防抖', defaultText: '200ms', scope: 'global' },
  { id: 'search.matchMode', category: '搜索', label: '默认匹配模式（AND/OR）', defaultText: 'AND', scope: 'global' },
  { id: 'search.sort', category: '搜索', label: '结果默认排序', defaultText: '相关度', scope: 'global' },
  { id: 'search.snippetLines', category: '搜索', label: '片段上下文行数', defaultText: '2', scope: 'global' },

  { id: 'graph.hops', category: '图谱', label: '局部图谱跳数', defaultText: '2', scope: 'global', wired: 'graphHops' },
  { id: 'graph.nodeThreshold', category: '图谱', label: '节点数降级阈值', defaultText: '3000', scope: 'global', wired: 'graphThreshold' },
  { id: 'graph.colorBy', category: '图谱', label: '节点着色依据', defaultText: '文件夹', scope: 'global', wired: 'graphColorBy' },
  { id: 'graph.showOrphans', category: '图谱', label: '显示孤立节点', defaultText: '开', scope: 'global', wired: 'graphShowOrphans' },
  { id: 'graph.showDangling', category: '图谱', label: '显示悬空链接幽灵节点', defaultText: '关', scope: 'global', wired: 'graphShowDangling' },

  { id: 'trash.expireDays', category: '回收站', label: '自动过期天数', defaultText: '30', scope: 'global', wired: 'trashExpireDays' },
  { id: 'trash.autoExpire', category: '回收站', label: '启用自动过期清理', defaultText: '开', scope: 'global', wired: 'trashAutoExpire' },

  { id: 'update.autoCheck', category: '更新', label: '自动检查更新', defaultText: '开', scope: 'global' },
  { id: 'update.frequency', category: '更新', label: '检查频率', defaultText: '每天', scope: 'global' },
  { id: 'update.channel', category: '更新', label: '更新通道', defaultText: 'stable', scope: 'global' },

  { id: 'index.threads', category: '索引', label: '索引线程数', defaultText: 'CPU 核数 - 1', scope: 'global' },
  { id: 'index.maxFileSize', category: '索引', label: '单文件大小上限（超出跳过并警告）', defaultText: '5MB', scope: 'global' },

  // FR-SET-01 的「关于」分类（2026-12-16 收尾补齐）：只读信息，不用「默认值（未接入）」伪装成设置项。
  { id: 'about.version', category: '关于', label: '版本', defaultText: '0.1.0', scope: 'global', info: 'version' },
  { id: 'about.platform', category: '关于', label: '平台', defaultText: '—', scope: 'global', info: 'platform' },
  { id: 'about.license', category: '关于', label: '许可', defaultText: 'MIT OR Apache-2.0（见仓库 LICENSE）', scope: 'global', info: 'license' },
  { id: 'about.update', category: '关于', label: '更新', defaultText: 'M9 更新与发布（当前版本不自动更新）', scope: 'global', info: 'update' },
];

export function itemsOf(category: string): readonly SettingItem[] {
  return SETTING_ITEMS.filter((item) => item.category === category);
}
