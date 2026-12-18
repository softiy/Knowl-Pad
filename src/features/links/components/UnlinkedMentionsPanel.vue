<script setup lang="ts">
// FR-LINK-16：当前笔记的未链接提及 → 预览 →（复用 link_rewrite_apply）执行 → 可回滚。
import { ref, watch } from 'vue';
import {
  linkRewriteApply, linkRewriteRollback, linkUnlinkedConvertPreview, linkUnlinkedMentions,
  type UnlinkedMention,
} from '@core/ipc/linkCommands';
import { asKpError } from '@core/ipc/errors';

const props = defineProps<{ activeRelPath: string | null }>();
const emit = defineEmits<{ converted: [sourceRelPath: string] }>();
const items = ref<UnlinkedMention[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const pending = ref<UnlinkedMention | null>(null);
const previewId = ref<string | null>(null);
const operationId = ref<string | null>(null);
let seq = 0;

async function load(): Promise<void> {
  const id = ++seq; error.value = null; pending.value = null; previewId.value = null;
  if (!props.activeRelPath) { items.value = []; loading.value = false; return; }
  loading.value = true;
  try { const got = await linkUnlinkedMentions(props.activeRelPath); if (id === seq) items.value = got; }
  catch (err) { if (id === seq) { error.value = asKpError(err).message; items.value = []; } }
  finally { if (id === seq) loading.value = false; }
}
watch(() => props.activeRelPath, () => void load(), { immediate: true });

async function askConvert(hit: UnlinkedMention): Promise<void> {
  error.value = null; operationId.value = null;
  if (!props.activeRelPath) return;
  try {
    const preview = await linkUnlinkedConvertPreview(hit.relPath, hit.line, hit.col, props.activeRelPath);
    previewId.value = preview.previewId; pending.value = hit;
  } catch (err) { error.value = asKpError(err).message; }
}

async function confirmConvert(): Promise<void> {
  const id = previewId.value; if (!id) return;
  const hit = pending.value;
  try {
    const result = await linkRewriteApply(id);
    operationId.value = result.operationId; previewId.value = null; pending.value = null;
    await load();
    if (hit) emit('converted', hit.relPath);
  } catch (err) { error.value = asKpError(err).message; }
}

async function rollback(): Promise<void> {
  if (!operationId.value) return;
  try { await linkRewriteRollback(operationId.value); operationId.value = null; await load(); }
  catch (err) { error.value = asKpError(err).message; }
}
</script>

<template>
  <div data-testid="unlinked-mentions">
    <div v-if="!activeRelPath" class="kp-unlinked__hint">打开一篇笔记，查看它的未链接提及</div>
    <p v-else-if="loading" class="kp-unlinked__hint">正在扫描全部笔记…</p>
    <p v-if="error" class="kp-unlinked__error" data-testid="unlinked-error">{{ error }}</p>
    <p v-else-if="activeRelPath && !loading && items.length === 0" class="kp-unlinked__hint" data-testid="unlinked-empty">没有未链接提及</p>
    <ul v-if="items.length > 0" class="kp-unlinked__list">
      <li v-for="hit in items" :key="hit.relPath + ':' + hit.line + ':' + hit.col" data-testid="unlinked-item">
        <button type="button" data-testid="unlinked-convert" @click="askConvert(hit)">转为链接</button>
        <span>{{ hit.relPath }}:{{ hit.line }} — {{ hit.context }}</span>
      </li>
    </ul>
    <div v-if="previewId && pending" data-testid="unlinked-preview">
      <p>将把 {{ pending.relPath }}:{{ pending.line }} 的“{{ pending.matchedText }}”转为链接（1 处）。</p>
      <button type="button" data-testid="unlinked-confirm" @click="confirmConvert">确认转为链接</button>
      <button type="button" data-testid="unlinked-cancel" @click="previewId = null; pending = null">取消</button>
    </div>
    <p v-if="operationId" class="kp-unlinked__hint" data-testid="unlinked-applied">
      已转为链接。 <button type="button" data-testid="unlinked-rollback" @click="rollback">回滚</button>
    </p>
  </div>
</template>

<style scoped>
.kp-unlinked__hint { color: var(--kp-muted, #888); font-size: 12px; }
.kp-unlinked__error { color: #b00020; font-size: 12px; }
.kp-unlinked__list { list-style: none; margin: 0; padding: 0; font-size: 12px; }
.kp-unlinked__list li { margin: 4px 0; }
.kp-unlinked__list span { display: block; color: var(--kp-muted, #888); }
</style>
