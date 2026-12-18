/** 编辑器内核适配层的公共契约（技术方案 §2.2 `KpEditorAdapter`；实现约束见 §7.4 ED-01~ED-06）。
 *
 * 其余模块**只依赖本接口**，M8 换内核（md-editor-v3 → CodeMirror 6）不外溢。
 */

export interface EditorOptions {
  initialValue?: string;
  readonly?: boolean;
  theme?: 'light' | 'dark';
  placeholder?: string;
}

export interface FindOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

/** 文件内匹配（偏移为 UTF-16 码元下标）。 */
export interface InFileMatch {
  from: number;
  to: number;
  text: string;
}

export interface ReplaceResult {
  replaced: number;
}

export interface CursorPosition {
  line: number;
  column: number;
}

/** `revealLine` 的附加语义。 */
export interface RevealOptions {
  /**
   * 定位后是否把焦点移进编辑区（默认 true：搜索/反链跳转后用户要能直接继续编辑）。
   * 查找替换面板必须传 false —— 否则每跳一处焦点就离开查找框，连续跳转/继续输入都会断（10.1/10.2）。
   */
  focus?: boolean;
}

export type EditorEvent = 'change' | 'cursor' | 'save';

export interface KpEditorAdapter {
  /** 挂载到给定宿主元素；重复挂载应复用同一实例（ED-01）。 */
  mount(el: HTMLElement, opts: EditorOptions): void;
  getValue(): string;
  /** 程序化写入**不得**触发 change（否则打开笔记即变脏）。 */
  setValue(content: string): void;
  on(event: EditorEvent, handler: (...args: unknown[]) => void): void;
  insertLink(target: string, alias?: string): void;
  /** 在光标选区处插入文本（M6 附件引用）；无法定位选区时返回 false。 */
  insertText(text: string): boolean;
  triggerSuggest(kind: 'link' | 'tag' | 'heading'): void;
  find(query: string, opts: FindOptions): InFileMatch[];
  replace(matches: InFileMatch[], replacement: string): ReplaceResult;
  /**
   * 滚动到第 line 行（**1-based**，与索引口径一致）并选中文本（FR-LINK-13）。
   *
   * `range`（可选，相对该行文本的字符偏移、左闭右开）给出时**精确选中该列区间**，
   * 用于"跳到命中处"（FR-SEARCH-07）；不给或区间非法时退回**整行选中**（反链的既有行为）。
   * 返回是否真的定位成功：引擎能力不足时返回 false，由调用方**如实降级**，绝不假装定位过。
   */
  revealLine(line: number, range?: { start: number; end: number }, options?: RevealOptions): boolean;
  /**
   * 把焦点交还编辑区（查找/替换面板关闭时用）。
   *
   * 不能靠"聚焦外层宿主 div"来还原焦点：那个 div 不可聚焦，`focus()` 是空操作（10.3 的根因）。
   */
  focusEditor(): void;
  /** 释放全部资源（DOM 监听器、定时器、编辑器实例）——ED-01。 */
  destroy(): void;
}

/** 尚未接入的功能（显式失败，绝不静默 no-op）。 */
export class EditorFeaturePendingError extends Error {
  constructor(feature: string, milestone: string) {
    super(`${feature} 尚未接入：需要索引/补全数据，计划在 ${milestone} 实现`);
    this.name = 'EditorFeaturePendingError';
  }
}
