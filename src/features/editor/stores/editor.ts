import { resolveConflictWith } from './editor_conflict';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { asKpError } from '@core/ipc/errors';
import { noteRead, noteWrite } from '@core/ipc/commands';
import { clampAutosaveDelay, persistAutosaveDelay, readAutosaveDelay } from './editor_settings';
import { createEditorTabs } from './editor_tabs';

// 常量与键名在 `editor_settings.ts`（设置 I/O 与编辑状态机分开，见那里的模块注释）；
// 这里再导出，保证既有引用（`@features/editor` 的 index）不用改。
export {
  AUTOSAVE_DEFAULT_MS,
  AUTOSAVE_MIN_MS,
  AUTOSAVE_MAX_MS,
  PREF_AUTOSAVE_DELAY_MS,
} from './editor_settings';
import type { DiffLine } from '@core/utils/diff';

export type EditorMode = 'edit' | 'split' | 'read';
export type ConflictChoice = 'loadExternal' | 'keepMine' | 'viewDiff';

/**
 * 待定位行（FR-LINK-13）：点击反链/搜索结果后由 store 记下，视图侧消费一次。
 *
 * 之所以放在 store（而不是组件里）：**打开笔记是异步的**，组件可能还没挂上，定位请求不能丢。
 */
export interface RevealRequest {
  relPath: string;
  line: number;
  /** 行内区间（相对该行文本）；只有"跳到命中处"才带（FR-SEARCH-07）。 */
  range?: { start: number; end: number };
}

export interface EditorBuffer {
  relPath: string;
  /** 当前编辑内容 */
  content: string;
  /** 上次加载/保存的内容（脏判定基线） */
  savedContent: string;
  /** 冲突检测基线（note_write 的 baseMtime） */
  mtimeMs: number;
  saving: boolean;
  error: string | null;
  /** 磁盘文件在打开期间被外部修改（FR-EDITOR-34） */
  conflict: boolean;
  /** 计数器：仅当 **store 侧整体替换**了内容时递增（如「加载外部版本」）。
   *  视图据此显式回灌内核——**不能**监听 content 本身，否则内核自己的编辑会被回灌并清空其撤销栈（AC-EDITOR-06）。 */
  replacedAt: number;
  /** 「查看差异」的结果（仅在与外部版本比较后填充） */
  diff: DiffLine[] | null;
  /**
   * AC-EDITOR-03：本缓冲处于「保留我的版本并覆盖」流程；覆盖前必须由后端备份磁盘原文件。
   * 失败后保持为 true，使后续普通保存/关窗刷盘仍带备份，绝不退化成无备份静默覆盖。
   */
  backupBeforeOverwrite?: boolean;
}

export { MTIME_UNKNOWN } from './editor_tabs';

import { AUTOSAVE_DEFAULT_MS } from './editor_settings';
import { createEditorScrollMemory } from './editorScrollMemory';

function toBuffer(relPath: string, content: string, mtimeMs: number): EditorBuffer {
  return {
    relPath,
    content,
    savedContent: content,
    mtimeMs,
    saving: false,
    error: null,
    conflict: false,
    replacedAt: 0,
    diff: null,
    backupBeforeOverwrite: false,
  };
}

/**
 * 编辑器状态（缓冲区 / 自动保存 / 冲突）。
 *
 * 职责边界：本 store 只管**内容与落盘**；渲染走 §7.2 的净化管线（`MarkdownView`），
 * 内核交互走 `KpEditorAdapter`（§7.4）——换内核不影响这里。
 */
async function readIntoNewTab(
  relPath: string,
  add: (buffer: EditorBuffer) => void,
  fail: (message: string) => void,
): Promise<void> {
  try {
    const note = await noteRead(relPath);
    add(toBuffer(relPath, note.content, note.mtimeMs));
  } catch (err) {
    fail(asKpError(err).message);
  }
}

export const useEditorStore = defineStore('editor', () => {
  const buffers = ref<EditorBuffer[]>([]);
  const activeRelPath = ref<string | null>(null);
/** 打开笔记失败时的可见原因（审计 F1：此前 rejection 被调用方 void 掉，界面毫无反应）。 */
const openError = ref<string | null>(null);
const pendingReveal = ref<RevealRequest | null>(null);
  const mode = ref<EditorMode>('edit');
  const autosaveDelayMs = ref(AUTOSAVE_DEFAULT_MS);
  /** 每个缓冲区的自动保存定时器（关闭/卸载时必须清掉，ED-01 的同源约束） */
  const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>(); const scroll = createEditorScrollMemory();
  function find(relPath: string): EditorBuffer | undefined {
    return buffers.value.find((b) => b.relPath === relPath);
  }

  function cancelAutosave(relPath: string): void {
    const timer = autosaveTimers.get(relPath);
    if (timer !== undefined) {
      clearTimeout(timer);
      autosaveTimers.delete(relPath);
    }
  }

  /** 打开笔记（已打开则仅激活，不重复读盘、不丢未保存内容）。 */
  async function openNote(relPath: string): Promise<void> {
    const existing = find(relPath);
    if (existing) {
      activeRelPath.value = relPath;
      return;
    }
    // 复用新标签页的读取路径（错误同样收敛为可见原因，审计 F1）
    await openNoteInNewTab(relPath);
    if (find(relPath) !== undefined) activeRelPath.value = relPath;
  }

  /** FR-EDITOR-25：在新标签页打开（已打开则不动作；**保持当前激活标签不变**，否则就不是新标签）。 */
  async function openNoteInNewTab(relPath: string): Promise<void> {
    if (find(relPath)) return;
    await readIntoNewTab(relPath, (buffer) => {
      openError.value = null;
      buffers.value = [...buffers.value, buffer];
    }, (message) => {
      openError.value = message;
    });
  }

  function isDirty(relPath: string): boolean {
    const buffer = find(relPath);
    return buffer ? buffer.content !== buffer.savedContent : false;
  }

  function hasUnsaved(): boolean {
    return buffers.value.some((b) => b.content !== b.savedContent);
  }

  const tabs = createEditorTabs({ buffers, activeRelPath, scroll, cancelAutosave, isDirty });

  /** 内容变更：更新缓冲、安排防抖保存（FR-EDITOR-30）。 */
  function updateContent(relPath: string, content: string): void {
    const buffer = find(relPath);
    if (!buffer || buffer.content === content) return;
    buffer.content = content;
    buffer.diff = null;
    cancelAutosave(relPath);
    autosaveTimers.set(
      relPath,
      setTimeout(() => {
        autosaveTimers.delete(relPath);
        void save(relPath);
      }, autosaveDelayMs.value),
    );
  }

  /**
   * 立即保存（Ctrl/Cmd+S，FR-EDITOR-31）：清掉防抖队列后写盘。
   *
   * `force` 供**显式保存命令**使用（M5 冒烟 7.5）：内容没改过不代表磁盘文件还在 ——
   * 打开笔记后在外部删除它，再执行「保存当前笔记」，幂等短路会让 note_write 根本不被调用，
   * 于是「文件不存在」永远浮不出来、命令面板误以为成功而关闭。自动保存/普通保存仍保持幂等。
   */
  async function save(relPath: string, options: { force?: boolean; backupExisting?: boolean } = {}): Promise<void> {
    const buffer = find(relPath);
    if (!buffer) return;
    cancelAutosave(relPath);
    if (!options.force && buffer.content === buffer.savedContent && !buffer.conflict) return; // 幂等
    buffer.saving = true;
    buffer.error = null;
    try {
      const baseMtime = buffer.mtimeMs >= 0 ? buffer.mtimeMs : undefined;
      // AC-EDITOR-03：仅当本次覆盖需要备份时传第 4 参（旧调用保持 3 参形状，默认行为不变）。
      const backupExisting = options.backupExisting === true || buffer.backupBeforeOverwrite === true;
      const result = backupExisting
        ? await noteWrite(relPath, buffer.content, baseMtime, true)
        : await noteWrite(relPath, buffer.content, baseMtime);
      buffer.mtimeMs = result.newMtime;
      buffer.savedContent = buffer.content;
      buffer.conflict = false;
      buffer.diff = null;
      buffer.backupBeforeOverwrite = false;
    } catch (err) {
      const kpError = asKpError(err);
      // 写冲突 = 磁盘在打开期间被外部修改（FR-EDITOR-34）：进入冲突态，交由用户选择
      buffer.conflict = kpError.code === 'E_WRITE_CONFLICT';
      buffer.error = kpError.message;
    } finally {
      buffer.saving = false;
    }
  }

  /** 保存全部（切换 Vault / 关闭窗口前调用；`force` 语义同 {@link save}）。 */
  async function saveAll(options: { force?: boolean } = {}): Promise<void> {
    await Promise.all(buffers.value.map((b) => save(b.relPath, options)));
  }

  /** 冲突处理三选项（FR-EDITOR-34）：加载外部 / 保留我的并覆盖 / 查看差异。 */
  /** 冲突处理三选项（FR-EDITOR-34）：实现见 editor_conflict.ts（审计 F3 的可见错误也在那里）。 */
  async function resolveConflict(relPath: string, choice: ConflictChoice): Promise<void> {
    await resolveConflictWith(find, save, relPath, choice);
  }

  /** 自动保存防抖时长（FR-EDITOR-30：0.5–5s 夹取）；立刻生效并**持久化**（DEBT-30）。 */
  function setAutosaveDelay(ms: number): void {
    const clamped = clampAutosaveDelay(ms);
    autosaveDelayMs.value = clamped;
    persistAutosaveDelay(clamped);
  }

  /**
   * 从全局偏好恢复自动保存防抖时长（DEBT-30）。
   *
   * 读不到或值非法（非数字 / NaN）⇒ **保持默认**：这是非关键设置，不为它弹错误横幅；
   * 但也不静默 —— 原因打到控制台（与 adapter 的降级提示同一口径，R-15）。
   */
  async function loadAutosaveDelay(): Promise<void> {
    // 三种情况的分工见 `editor_settings.ts::readAutosaveDelay` 的注释
    const loaded = await readAutosaveDelay();
    if (loaded !== null) autosaveDelayMs.value = loaded;
  }

  function setMode(next: EditorMode): void {
    mode.value = next;
  }

  /**
   * 打开来源笔记并请求定位（FR-LINK-13 的行级；FR-SEARCH-07 的列级命中）。
   *
   * `range` 只在传了才写进请求对象：既有用例断言的是 `{relPath, line}` 这一形状，
   * 不传时保持原样（不引入多余的 `range: undefined`）。
   */
  async function reveal(
    relPath: string,
    line: number,
    range?: { start: number; end: number },
  ): Promise<void> {
    await openNote(relPath);
    pendingReveal.value = range ? { relPath, line, range } : { relPath, line };
  }

  /** 视图消费完定位请求后清除（避免重复定位）。 */
  function clearReveal(): void {
    pendingReveal.value = null;
  }

  return {
    pendingReveal,
    reveal,
    clearReveal,
    buffers,
    activeRelPath, ...scroll,
    openError,
    mode,
    autosaveDelayMs,
    openNote,
    openNoteInNewTab,
    isDirty,
    hasUnsaved,
    updateContent,
    save,
    saveAll,
    resolveConflict,
    ...tabs,
    setAutosaveDelay,
    loadAutosaveDelay,
    setMode,
  };
});
