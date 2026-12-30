/**
 * 笔记 / 文件夹改名与移动的**链接改写确认流**（P0-04；FR-FILE-20/22/25/28；AC-FILE-01/02、AC-LINK-03、SC-06）。
 *
 * 为什么要独立于 `fileOps`：`file_rename` / `file_move` 命令本身**不含链接改写**（PRD §5.3.2）；
 * 笔记/目录的改名与移动必须走 `link_rewrite_preview → apply`（改名与改写是一次原子可回滚操作）。
 * 编排（预览 → 确认 → 执行 → 回滚，含编辑器/本地树跟随）放这里；`fileOps` 只负责分流，
 * `RenameRewriteDialog` 只负责展示与触发，三者都不重复实现同一段状态机。
 *
 * 约定（与后端 link_rewrite_* 的契约）：`rename: { from, to }` 里的 from/to 是 **Vault 相对路径**，
 * 预览与执行都带同一份规格；0 处链接时预览为 0 文件 / 0 处，仍可确认完成改名。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { asKpError } from '@core/ipc/errors';
import {
  fileMove,
  fileRename,
  type ConflictPolicy,
  type RenameResult,
} from '@core/ipc/commands';
import {
  linkRewriteApply,
  linkRewritePreview,
  linkRewriteRollback,
  type RenameSpec,
  type RewritePreview,
  type RewriteResult,
} from '@core/ipc/linkCommands';
import { useEditorStore } from '@features/editor';
import { isSameRelPath, normalizeRelPath } from '../logic';
import { useFileTreeStore } from './fileTree';
import { caseInsensitiveFs } from './platformFs';
import type { TreeRow } from '../types';

export type RenameRewriteKind = 'rename' | 'move';
export type RenameRewritePhase =
  | 'previewing'
  | 'ready'
  | 'applying'
  | 'applied'
  | 'rollingBack'
  | 'rolledBack'
  | 'failed';

export interface RenameRewriteSession {
  kind: RenameRewriteKind;
  from: string;
  to: string;
  isDir: boolean;
  phase: RenameRewritePhase;
  /** 只读预览结果（`link_rewrite_preview`）：文件数 / 处数 / skipped / 逐文件处数。 */
  preview: RewritePreview | null;
  /** 执行结果（`link_rewrite_apply`）：含回滚凭据 operationId。 */
  result: RewriteResult | null;
  /** 预览或执行失败的可读原因（R-15：在对话框里可见）。 */
  error: string | null;
  /** 回滚失败原因（不静默：文件可能停在中间状态，备份仍保留）。 */
  rollbackError: string | null;
}

export interface RenameRewriteInput {
  kind: RenameRewriteKind;
  from: string;
  to: string;
  isDir: boolean;
}

/**
 * 该改名/移动是否必须走链接改写确认流（FR-FILE-20/25）：
 * - 目录（含文件夹移动的递归改写）⇒ 是；
 * - 笔记（`.md`，或文件树里 kind='note'）⇒ 是；
 * - 附件等非笔记文件（不涉及 wikilink 语义）⇒ 否，仍直接 file_rename / file_move。
 */
export function requiresLinkRewrite(
  relPath: string,
  isDirHint: boolean | undefined,
  rows: readonly TreeRow[],
): boolean {
  const row = rows.find((item) => item.relPath === relPath);
  if (isDirHint ?? row?.isDir ?? false) return true;
  if (row && row.kind !== 'note') return false;
  return /\.md$/i.test(relPath);
}

/**
 * 移动目标是否与当前位置相同（大小写口径按平台事实 `vault_current.caseInsensitiveFs`，R-09）。
 * 从 `fileOps` 挪到这里：移动入口的各分支共用，避免两处判定漂移（也守住 CODE-11 行数线）。
 */
export async function sameRelPathTarget(to: string, from: string): Promise<boolean> {
  if (normalizeRelPath(to) === normalizeRelPath(from)) return true;
  return isSameRelPath(to, from, await caseInsensitiveFs());
}

export type RenameMoveOutcome =
  | { kind: 'rewrite' }
  | { kind: 'direct'; result: RenameResult };

export interface RenameMoveAction {
  mode: 'rename' | 'move';
  from: string;
  to: string;
  /** 来自右键菜单的 isDir 提示（拖拽等入口没有时由 rows 推断）。 */
  isDirHint: boolean | undefined;
  policy: ConflictPolicy;
  rows: readonly TreeRow[];
}

/**
 * 改名/移动的统一分流（文件树各入口共用）：
 * - 笔记/文件夹：进入链接改写确认流（`begin` 只读预览；磁盘零改动）；
 * - 附件等非笔记：沿用既有 `file_rename` / `file_move`（含冲突策略、备份与编辑器/树跟随）。
 * 0 处链接的笔记/文件夹仍走改写流：预览 0 文件 0 处后确认即可完成改名（FR-FILE-20/22）。
 */
export async function runRenameOrMove(action: RenameMoveAction): Promise<RenameMoveOutcome> {
  const { mode, from, to, isDirHint, policy, rows } = action;
  if (requiresLinkRewrite(from, isDirHint, rows)) {
    const row = rows.find((item) => item.relPath === from);
    useRenameRewriteStore().begin({ kind: mode, from, to, isDir: isDirHint ?? row?.isDir ?? false });
    return { kind: 'rewrite' };
  }
  const result = mode === 'rename' ? await fileRename(from, to, policy) : await fileMove(from, to, policy);
  useEditorStore().followRenameUnder(result.from, result.to);
  useFileTreeStore().pathMoved(result.from, result.to);
  return { kind: 'direct', result };
}

export const useRenameRewriteStore = defineStore('renameRewrite', () => {
  const session = ref<RenameRewriteSession | null>(null);
  /** 请求代次：取消 / 重新预览 / 切换下一次操作后，在飞的旧响应必须作废（不串状态）。 */
  let seq = 0;

  /** 只读预览；成功进入 ready（可确认），失败进入 failed（错误可见 + 可重试预览）。 */
  async function runPreview(): Promise<void> {
    const current = session.value;
    if (!current) return;
    seq += 1;
    const mine = seq;
    current.phase = 'previewing';
    current.error = null;
    current.preview = null;
    current.result = null;
    current.rollbackError = null;
    const spec: RenameSpec = { from: current.from, to: current.to };
    try {
      const preview = await linkRewritePreview(current.from, current.to, spec);
      if (mine !== seq || !session.value) return;
      session.value.preview = preview;
      session.value.phase = 'ready';
    } catch (err) {
      if (mine !== seq || !session.value) return;
      session.value.error = asKpError(err).message;
      session.value.phase = 'failed';
    }
  }

  /** 打开确认流并立即开始只读预览（此时磁盘零改动）。 */
  function begin(input: RenameRewriteInput): void {
    seq += 1;
    session.value = {
      ...input,
      phase: 'previewing',
      preview: null,
      result: null,
      error: null,
      rollbackError: null,
    };
    void runPreview();
  }

  /** 失败后重新预览（apply 失败会消费 previewId，必须重新预览才能再执行）。 */
  function retryPreview(): void {
    if (!session.value) return;
    void runPreview();
  }

  /** 用户确认：执行改名/移动 + 链接改写（一次原子操作，含备份）；成功后编辑器与树跟随新路径。 */
  async function apply(): Promise<void> {
    const current = session.value;
    if (!current || current.phase !== 'ready' || !current.preview) return;
    const mine = seq;
    const { from, to, preview } = current;
    current.phase = 'applying';
    current.error = null;
    const spec: RenameSpec = { from, to };
    try {
      const result = await linkRewriteApply(preview.previewId, spec);
      if (mine !== seq || !session.value) return;
      session.value.result = result;
      session.value.phase = 'applied';
      // FR-FILE-28 / AC-FILE-05：编辑器跟随（含未保存内容与目录子树），本地树同样移动节点。
      useEditorStore().followRenameUnder(from, to);
      useFileTreeStore().pathMoved(from, to);
    } catch (err) {
      if (mine !== seq || !session.value) return;
      // 预览凭据已被后端消费（一次性）；失败后只能重新预览，不能拿旧 previewId 重试。
      session.value.error = asKpError(err).message;
      session.value.phase = 'failed';
    }
  }

  /**
   * 回滚本次操作（AC-FILE-02）：后端先恢复被改写文件、再把文件改回旧路径；
   * 成功后编辑器与本地树也**反向跟随**，避免停在旧路径上触发「文件已不存在」。
   */
  async function rollback(): Promise<void> {
    const current = session.value;
    if (!current || current.phase !== 'applied' || !current.result) return;
    const mine = seq;
    const { from, to, result } = current;
    current.phase = 'rollingBack';
    current.rollbackError = null;
    try {
      await linkRewriteRollback(result.operationId);
      if (mine !== seq || !session.value) return;
      session.value.phase = 'rolledBack';
      useEditorStore().followRenameUnder(to, from);
      useFileTreeStore().pathMoved(to, from);
    } catch (err) {
      if (mine !== seq || !session.value) return;
      // 回滚失败保留「已执行」态与原因：用户可再试；文件可能停在中间状态（备份仍在）。
      session.value.phase = 'applied';
      session.value.rollbackError = asKpError(err).message;
    }
  }

  /** 取消 / 关闭：不发任何写命令（取消不动）；执行中不允许取消（避免留下孤儿操作）。 */
  function cancel(): void {
    const current = session.value;
    if (!current) return;
    if (current.phase === 'applying' || current.phase === 'rollingBack') return;
    seq += 1;
    session.value = null;
  }

  /** 切库等场景丢弃状态（不调 IPC）。 */
  function reset(): void {
    seq += 1;
    session.value = null;
  }

  return { session, begin, retryPreview, apply, rollback, cancel, reset };
});
