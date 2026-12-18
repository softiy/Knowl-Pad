<script setup lang="ts">
// FR-LAYOUT-03：当前笔记上下文的 出链 / 标签 / 属性（只读 frontmatter）三页；由 LinksPanel 的标签页切换驱动。
import { computed, ref, watch } from 'vue';
import { linkOutgoing, type OutgoingLink } from '@core/ipc/linkCommands';
import { asKpError } from '@core/ipc/errors';
import { useEditorStore } from '@features/editor';
import { noteContextOf, type NoteProperty } from '../noteContext';

const props = defineProps<{ activeRelPath: string | null; tab: 'outgoing' | 'tags' | 'properties' }>();
const emit = defineEmits<{ open: [payload: { relPath: string; line: number }] }>();
const editor = useEditorStore();
const content = computed(() => editor.buffers.find((b) => b.relPath === props.activeRelPath)?.content ?? '');
const outgoing = ref<OutgoingLink[]>([]);
const tags = ref<string[]>([]);
const properties = ref<NoteProperty[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
let seq = 0;

function loadText(): void {
  if (!props.activeRelPath) { tags.value = []; properties.value = []; return; }
  const ctx = noteContextOf(content.value); tags.value = ctx.tags; properties.value = ctx.properties;
}

async function loadOutgoing(): Promise<void> {
  const id = ++seq; const rel = props.activeRelPath;
  if (!rel) { outgoing.value = []; return; }
  loading.value = true; error.value = null;
  try { const result = await linkOutgoing(rel); if (id === seq) outgoing.value = result; }
  catch (err) { if (id === seq) error.value = asKpError(err).message; }
  finally { if (id === seq) loading.value = false; }
}

watch(() => [props.activeRelPath, props.tab], () => {
  error.value = null;
  if (props.tab === 'outgoing') void loadOutgoing(); else loadText();
}, { immediate: true });
watch(content, () => { if (props.tab !== 'outgoing') loadText(); });
</script>

<template>
  <div data-testid="note-context" :data-tab="tab">
    <p v-if="!activeRelPath" class="kp-context__hint">打开一篇笔记即可查看当前上下文</p>
    <p v-else-if="error" class="kp-context__error" data-testid="note-context-error">{{ error }}</p>
    <p v-else-if="loading" class="kp-context__hint">加载中…</p>
    <template v-else-if="tab === 'outgoing'">
      <p v-if="outgoing.length === 0" class="kp-context__hint" data-testid="outgoing-empty">这篇笔记没有出链</p>
      <ul v-else class="kp-context__list" data-testid="outgoing-list">
        <li v-for="(link, i) in outgoing" :key="`${link.line}:${link.col}:${i}`" data-testid="outgoing-item">
          <button v-if="link.dstRelPath" type="button" @click="emit('open', { relPath: link.dstRelPath, line: 1 })">{{ link.targetRef }}</button>
          <span v-else>{{ link.targetRef }}</span>
          <small>第 {{ link.line }} 行 · {{ link.status }} · {{ link.linkKind }}</small>
        </li>
      </ul>
    </template>
    <template v-else-if="tab === 'tags'">
      <p v-if="tags.length === 0" class="kp-context__hint" data-testid="tags-empty">这篇笔记没有标签</p>
      <ul v-else class="kp-context__chips" data-testid="note-tags-list">
        <li v-for="tag in tags" :key="tag" data-testid="note-tag">#{{ tag }}</li>
      </ul>
    </template>
    <template v-else>
      <p v-if="properties.length === 0" class="kp-context__hint" data-testid="properties-empty">这篇笔记没有 frontmatter 属性</p>
      <dl v-else class="kp-context__props" data-testid="note-properties-list">
        <template v-for="prop in properties" :key="prop.key"><dt>{{ prop.key }}</dt><dd>{{ prop.value || '（空）' }}</dd></template>
      </dl>
    </template>
  </div>
</template>

<style scoped>
.kp-context__hint { color: var(--kp-muted, #888); font-size: 12px; }
.kp-context__error { color: #b00020; }
.kp-context__list { margin: 0; padding: 0; list-style: none; } .kp-context__list li { margin: 4px 0; } .kp-context__list small { display: block; color: var(--kp-muted, #888); }
.kp-context__chips { display: flex; flex-wrap: wrap; gap: 4px; list-style: none; margin: 0; padding: 0; }
.kp-context__chips li { border: 1px solid var(--kp-border, #ddd); border-radius: 3px; padding: 1px 5px; }
.kp-context__props { display: grid; grid-template-columns: auto 1fr; gap: 4px 8px; margin: 0; font-size: 12px; } .kp-context__props dt { font-weight: 600; } .kp-context__props dd { margin: 0; word-break: break-word; }
</style>
