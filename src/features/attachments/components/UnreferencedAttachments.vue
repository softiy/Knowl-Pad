<script setup lang="ts">
// FR-ATTACH-09（M6）：未引用附件检测 + 勾选批量删除（走既有 file_delete 软删除；回收站完整语义归 M7）。
import { ref } from 'vue';
import { attachmentUnreferencedList, type AttachmentUnreferencedItem } from '@core/ipc/attachCommands';
import { fileDelete } from '@core/ipc/commands';
import { asKpError } from '@core/ipc/errors';
import { useFileTreeStore } from '@features/file-tree/stores/fileTree';

const tree = useFileTreeStore();
const open = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const rows = ref<AttachmentUnreferencedItem[]>([]);
const selected = ref<string[]>([]);

async function load(): Promise<void> {
  loading.value = true; error.value = null;
  try {
    rows.value = await attachmentUnreferencedList();
    selected.value = rows.value.map((r) => r.relPath);
  } catch (err) { error.value = asKpError(err).message; }
  finally { loading.value = false; }
}
function show(): void { open.value = true; void load(); }
function toggle(relPath: string, checked: boolean): void {
  selected.value = checked ? [...selected.value, relPath] : selected.value.filter((p) => p !== relPath);
}
function toggleAll(checked: boolean): void { selected.value = checked ? rows.value.map((r) => r.relPath) : []; }
async function removeSelected(): Promise<void> {
  if (selected.value.length === 0) return;
  if (!window.confirm(`将 ${selected.value.length} 个未引用附件移入回收站？`)) return;
  error.value = null;
  for (const relPath of [...selected.value]) {
    try { await fileDelete(relPath); tree.pathRemoved(relPath); }
    catch (err) { error.value = asKpError(err).message; }
  }
  await load();
}
</script>

<template>
  <button type="button" class="kp-orphan-trigger" data-testid="unreferenced-attachments" title="未引用附件" @click="show">未引用</button>
  <div v-if="open" class="kp-orphan-backdrop" data-testid="unreferenced-dialog" @click.self="open = false">
    <section class="kp-orphan-dialog" role="dialog" aria-modal="true" aria-label="未引用附件">
      <header><strong>未引用附件</strong><button type="button" data-testid="unreferenced-close" @click="open = false">关闭</button></header>
      <p v-if="loading" data-testid="unreferenced-loading">正在检查…</p>
      <p v-else-if="error" role="alert" data-testid="unreferenced-error">{{ error }}</p>
      <template v-else>
        <p class="kp-orphan-boundary" data-testid="unreferenced-boundary">
          仅识别 wikilink / 嵌入与标准 Markdown 行内图片、链接；引用式链接（[x][ref]）、HTML &lt;img&gt;/&lt;a&gt; 与裸 URL 自动链接暂不识别。删除前请确认（移入回收站可恢复）。
        </p>
        <p v-if="rows.length === 0" data-testid="unreferenced-empty">没有未引用附件。</p>
        <template v-else>
          <label class="kp-orphan-all"><input type="checkbox" data-testid="unreferenced-all" :checked="selected.length === rows.length" @change="toggleAll(($event.target as HTMLInputElement).checked)">全选</label>
          <ul class="kp-orphan-list">
            <li v-for="row in rows" :key="row.relPath">
              <label><input type="checkbox" :data-testid="`unreferenced-item-${row.relPath}`" :checked="selected.includes(row.relPath)" @change="toggle(row.relPath, ($event.target as HTMLInputElement).checked)"><span>{{ row.relPath }}</span></label>
            </li>
          </ul>
          <button type="button" data-testid="unreferenced-delete" :disabled="selected.length === 0" @click="removeSelected">移入回收站（{{ selected.length }}）</button>
        </template>
      </template>
    </section>
  </div>
</template>

<style scoped>
.kp-orphan-trigger { flex: 0 0 auto; font-size: 11px; padding: 0 4px; border: 1px solid var(--kp-border, #ddd); border-radius: 3px; background: none; cursor: pointer; }
.kp-orphan-backdrop { position: fixed; inset: 0; z-index: 1100; display: flex; align-items: center; justify-content: center; background: rgb(0 0 0 / 35%); }
.kp-orphan-dialog { width: min(520px, 94vw); max-height: 80vh; overflow: auto; padding: 12px; background: var(--kp-bg); color: var(--kp-fg); border-radius: 6px; font-size: 13px; }
.kp-orphan-dialog header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.kp-orphan-list { list-style: none; margin: 4px 0 10px; padding: 0; } .kp-orphan-list li { padding: 3px 0; word-break: break-all; }
.kp-orphan-all { display: block; margin: 4px 0; }
</style>
