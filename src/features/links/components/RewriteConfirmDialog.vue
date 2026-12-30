<script setup lang="ts">
import RewriteConfirmPanel from '@shared/components/RewriteConfirmPanel.vue';
import { linkRewriteApply, linkRewritePreview, linkRewriteRollback } from '@core/ipc/linkCommands';
import type { RewritePreview, RewriteResult } from '@core/ipc/linkCommands';

/**
 * 链接域的**批量改写**确认（FR-FILE-21/22）—— 薄容器：
 * "预览 → 确认 → 回滚"的骨架在 `@shared/components/RewriteConfirmPanel.vue`，
 * 本文件只把三个动作接到 `link_rewrite_*` 命令上。
 *
 * **不再提供"同时改名"**（P0-04 的收敛）：笔记/文件夹的重命名、移动统一走文件树入口
 * （`RenameRewriteDialog`），那里用 `rename: { from, to }` 表达 Vault 相对路径的改名/移动，
 * 并由后端冻结在校验与回滚链路里。若这里保留第二套"改名"输入，就会出现两条语义不同、
 * 责任边界不清的 rename 通路（也与新的 rename 安全守卫/冲突策略脱节）。
 */

/** 预览结果只读地读一遍（面板持有原件）：两处状态不互抄，避免"谁先更新"的时序问题。 */
function editsOf(raw: unknown): RewritePreview['edits'] {
  return (raw as RewritePreview | null)?.edits ?? [];
}

function onPreview(from: string, to: string): Promise<unknown> {
  return linkRewritePreview(from, to);
}

function onApply(_from: string, _to: string, raw: unknown): Promise<RewriteResult> {
  return linkRewriteApply((raw as RewritePreview).previewId);
}

/** 回滚只需要 operationId（AC-FILE-02）—— 它是**本次执行**的凭据，不在预览里。 */
function onRollback(result: RewriteResult): Promise<void> {
  return linkRewriteRollback(result.operationId);
}
</script>

<template>
  <RewriteConfirmPanel
    :on-preview="onPreview"
    :on-apply="onApply"
    :on-rollback="onRollback"
    unit-label="链接"
  >
    <template #preview-items="{ preview }">
      <li v-for="e in editsOf(preview)" :key="e.relPath">
        {{ e.relPath }}（{{ e.hits }} 处）
        <ul v-if="e.occurrences.length" data-testid="rewrite-preview-diff">
          <li v-for="(o, i) in e.occurrences" :key="e.relPath + '-' + i">
            第 {{ o.line }} 行：<code>{{ o.before }}</code> → <code>{{ o.after }}</code>
          </li>
        </ul>
      </li>
    </template>
  </RewriteConfirmPanel>
</template>
