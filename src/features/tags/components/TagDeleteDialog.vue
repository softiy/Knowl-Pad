<script setup lang="ts">
// FR-TAG-11：标签删除走共用 RewriteConfirmPanel 的两步确认（预览→确认→一次性 preview→备份/回滚）。
import { ref } from 'vue';
import RewriteConfirmPanel from '@shared/components/RewriteConfirmPanel.vue';
import { tagDeleteApply, tagDeletePreview } from '@core/ipc/tagCommands';
import { linkRewriteRollback } from '@core/ipc/linkCommands';
import { E_PREVIEW_EXPIRED, KpError, asKpError, isPreviewExpired } from '@core/ipc/errors';
import type { RewritePreview, RewriteResult } from '@core/ipc/linkCommands';

const props = defineProps<{ tagNorm: string }>();
const emit = defineEmits<{ deleted: [result: RewriteResult] }>();
const needsRepreview = ref(false);

function editsOf(raw: unknown): RewritePreview['edits'] {
  return (raw as RewritePreview | null)?.edits ?? [];
}
function applyErrorKind(err: unknown): 'expired' | 'other' {
  return isPreviewExpired(err) ? 'expired' : 'other';
}
async function onPreview(from: string): Promise<unknown> {
  needsRepreview.value = false;
  return tagDeletePreview(from.trim());
}
async function onApply(from: string, _to: string, raw: unknown): Promise<RewriteResult> {
  try { return await tagDeleteApply(from.trim(), (raw as RewritePreview).previewId); }
  catch (err) {
    if (isPreviewExpired(err)) {
      needsRepreview.value = true;
      throw new KpError({ code: E_PREVIEW_EXPIRED, message: `预览已过期（previewId 一次性消费），请重新点击『预览』后再确认。${asKpError(err).message}` });
    }
    throw err;
  }
}
async function onRollback(outcome: RewriteResult): Promise<void> { await linkRewriteRollback(outcome.operationId); }
</script>

<template>
  <RewriteConfirmPanel
    :on-preview="onPreview" :on-apply="onApply" :on-rollback="onRollback"
    :ask-to="false" :default-from="props.tagNorm"
    :can-apply="!needsRepreview" :classify-apply-error="applyErrorKind"
    unit-label="标签" action-label="删除标签"
    @applied="emit('deleted', $event as RewriteResult)"
  >
    <template #inputs="{ previewing }">
      <p class="kp-tag-delete__hint">删除 <code>{{ props.tagNorm }}</code> 及全部层级子孙（正文与 frontmatter）；改写前备份，可从备份回滚。</p>
      <p v-if="needsRepreview" class="kp-tag-delete__warn">预览已过期，请重新点击『预览』后再确认。</p>
      <p v-if="previewing" class="kp-tag-delete__hint">正在扫描全部笔记…</p>
    </template>
    <template #preview-items="{ preview }">
      <li v-for="e in editsOf(preview)" :key="e.relPath">
        {{ e.relPath }}（{{ e.hits }} 处）
        <ul v-if="e.occurrences.length" data-testid="tag-delete-preview-diff">
          <li v-for="(o, i) in e.occurrences" :key="e.relPath + '-' + i">第 {{ o.line }} 行：<code>{{ o.before }}</code> → <code>{{ o.after }}</code></li>
        </ul>
      </li>
    </template>
  </RewriteConfirmPanel>
</template>

<style scoped>
.kp-tag-delete__hint { color: #666; font-size: 12px; margin: 2px 0; }
.kp-tag-delete__warn { color: #b26a00; background: #fff4e5; font-size: 12px; margin: 2px 0; padding: 4px 6px; }
</style>
