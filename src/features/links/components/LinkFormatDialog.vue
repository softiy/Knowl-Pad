<script setup lang="ts">
import { ref, watch } from 'vue';
import { linkFormatPreview, linkRewriteApply, linkRewriteRollback } from '@core/ipc/linkCommands';
import type { LinkFormatPreview, LinkFormatTarget, RewriteResult } from '@core/ipc/linkCommands';

// FR-LINK-23：链接格式批量转换。预览只读；确认/回滚复用 M4 的 link_rewrite_apply/rollback。
const target = ref<LinkFormatTarget>('shortest');
const preview = ref<LinkFormatPreview | null>(null);
const result = ref<RewriteResult | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);

watch(target, () => { preview.value = null; error.value = null; });

function describe(err: unknown): string {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : String(err);
}

async function runPreview(): Promise<void> {
  busy.value = true; error.value = null;
  try { preview.value = await linkFormatPreview(target.value); }
  catch (err) { preview.value = null; error.value = describe(err); }
  finally { busy.value = false; }
}

async function runApply(): Promise<void> {
  if (preview.value === null) return;
  busy.value = true; error.value = null;
  try { result.value = await linkRewriteApply(preview.value.previewId); }
  catch (err) { error.value = describe(err); }
  finally { busy.value = false; }
}

async function runRollback(): Promise<void> {
  if (result.value === null) return;
  busy.value = true; error.value = null;
  try { await linkRewriteRollback(result.value.operationId); result.value = null; }
  catch (err) { error.value = describe(err); }
  finally { busy.value = false; }
}
</script>

<template>
  <div class="kp-linkformat" data-testid="link-format-dialog">
    <label>
      目标格式
      <select v-model="target" data-testid="link-format-target" :disabled="busy">
        <option value="shortest">最短路径 [[note]]</option>
        <option value="fullRelative">完整相对路径 [[folder/note]]</option>
      </select>
    </label>
    <button type="button" data-testid="link-format-preview" :disabled="busy" @click="void runPreview()">预览</button>
    <p v-if="error" class="kp-linkformat__error" role="alert" data-testid="link-format-error">{{ error }}</p>
    <template v-if="preview">
      <p data-testid="link-format-summary">将转换 {{ preview.fileCount }} 个文件、{{ preview.spanCount }} 处链接</p>
      <ul v-if="preview.edits.length" data-testid="link-format-edits">
        <li v-for="edit in preview.edits" :key="edit.relPath">
          {{ edit.relPath }}（{{ edit.hits }} 处）
          <ul v-if="edit.occurrences.length">
            <li v-for="(o, i) in edit.occurrences.slice(0, 3)" :key="edit.relPath + '-' + i">
              第 {{ o.line }} 行：<code>{{ o.before }}</code> → <code>{{ o.after }}</code>
            </li>
          </ul>
        </li>
      </ul>
      <p v-if="preview.skipped.length" data-testid="link-format-skipped">
        已跳过 {{ preview.skipped.length }} 项（原样保留）：{{ preview.skipped.join('；') }}
      </p>
      <button type="button" data-testid="link-format-apply" :disabled="busy || preview.fileCount === 0" @click="void runApply()">
        确认转换
      </button>
    </template>
    <p v-if="result" data-testid="link-format-result">
      已转换 {{ result.fileCount }} 个文件、{{ result.spanCount }} 处。
      <button type="button" data-testid="link-format-rollback" :disabled="busy" @click="void runRollback()">回滚本次转换</button>
    </p>
  </div>
</template>

<style scoped>
.kp-linkformat { display: grid; gap: 4px; margin-top: 4px; }
.kp-linkformat__error { color: #b00020; }
</style>
