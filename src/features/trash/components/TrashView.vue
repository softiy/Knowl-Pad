<script setup lang="ts">
// 回收站视图（M7 FR-TRASH-03/04/06/08）：分页列表 + 恢复冲突三态 + 二次确认。
import { computed, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { asKpError } from '@core/ipc/errors';
import type { RestoreConflictPolicy, TrashItem } from '@core/ipc/trashCommands';
import { useTrashStore } from '../store';

const emit = defineEmits<{ close: []; restored: [relPath: string] }>();
const trash = useTrashStore();
const { items, total, page, totalPages, warnings, loading, busy, error } = storeToRefs(trash);
const conflict = ref<TrashItem | null>(null);
const pendingDelete = ref<TrashItem | null>(null);
const confirmEmpty = ref(false);
const relocateOpen = ref(false);
const relocateDir = ref('');
const actionError = ref<string | null>(null);

/**
 * PERF-02：总项 >200 时按固定行高做窗口化；TrashPage.pageSize 仍固定 50。
 * 分页契约不变，虚拟化只限制当前页 50 行的 DOM 数量。
 */
const VIRTUAL_THRESHOLD = 200;
const TRASH_ROW_HEIGHT = 56;
const TRASH_OVERSCAN = 4;
const listScrollRef = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(400);
const virtual = computed(() => total.value > VIRTUAL_THRESHOLD);
const startIndex = computed(() =>
  virtual.value ? Math.max(0, Math.floor(scrollTop.value / TRASH_ROW_HEIGHT) - TRASH_OVERSCAN) : 0,
);
const endIndex = computed(() => {
  if (!virtual.value) return items.value.length;
  const visible = Math.ceil(viewportHeight.value / TRASH_ROW_HEIGHT) + TRASH_OVERSCAN * 2;
  return Math.min(items.value.length, startIndex.value + visible);
});
const visibleRows = computed(() =>
  items.value.slice(startIndex.value, endIndex.value).map((item, offset) => ({
    item,
    index: startIndex.value + offset,
  })),
);
const listStyle = computed(() =>
  virtual.value ? { height: `${items.value.length * TRASH_ROW_HEIGHT}px`, position: 'relative' as const } : undefined,
);
function rowStyle(index: number) {
  if (!virtual.value) return undefined;
  return {
    position: 'absolute' as const,
    left: '0',
    right: '0',
    top: '0',
    height: `${TRASH_ROW_HEIGHT}px`,
    transform: `translateY(${index * TRASH_ROW_HEIGHT}px)`,
  };
}
function onTrashScroll(): void {
  const el = listScrollRef.value;
  if (!el) return;
  scrollTop.value = el.scrollTop;
  if (el.clientHeight > 0) viewportHeight.value = el.clientHeight;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function formatDate(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

async function restore(item: TrashItem, policy?: RestoreConflictPolicy): Promise<void> {
  actionError.value = null;
  try {
    const result = await trash.restore(item.trashId, policy);
    conflict.value = null; relocateOpen.value = false; relocateDir.value = '';
    emit('restored', result.relPath);
  } catch (err) {
    const e = asKpError(err);
    if (e.code === 'E_TRASH_RESTORE_CONFLICT') {
      conflict.value = item; relocateOpen.value = false;
    } else actionError.value = e.message;
  }
}
async function chooseRelocate(): Promise<void> {
  if (conflict.value !== null) await restore(conflict.value, { targetDir: relocateDir.value.trim() });
}
async function confirmDelete(): Promise<void> {
  if (pendingDelete.value === null) return;
  const item = pendingDelete.value;
  actionError.value = null;
  try { await trash.remove(item.trashId); pendingDelete.value = null; }
  catch (err) { actionError.value = asKpError(err).message; }
}
async function doEmpty(): Promise<void> {
  actionError.value = null;
  try { await trash.empty(); confirmEmpty.value = false; }
  catch (err) { actionError.value = asKpError(err).message; }
}
</script>

<template>
  <section class="kp-trash" data-testid="trash-view" aria-label="回收站">
    <header class="kp-trash__head">
      <h2>回收站</h2>
      <span data-testid="trash-total">共 {{ total }} 项</span>
      <button type="button" data-testid="trash-refresh" :disabled="loading" @click="trash.load()">刷新</button>
      <button type="button" data-testid="trash-empty" :disabled="busy || total === 0" @click="confirmEmpty = true">清空回收站</button>
      <button type="button" data-testid="trash-close" @click="emit('close')">关闭</button>
    </header>
    <p v-if="error" role="alert" class="kp-trash__error" data-testid="trash-error">
      {{ error }} <button type="button" data-testid="trash-retry" @click="trash.load()">重试</button>
    </p>
    <p v-if="actionError" role="alert" class="kp-trash__error" data-testid="trash-action-error">{{ actionError }}</p>
    <ul v-if="warnings.length > 0" class="kp-trash__warn" data-testid="trash-warnings">
      <li v-for="(w, i) in warnings" :key="i">{{ w }}</li>
    </ul>
    <p v-if="loading" data-testid="trash-loading">正在读取回收站…</p>
    <p v-else-if="items.length === 0 && error === null" data-testid="trash-empty-state">回收站是空的。</p>
    <div v-else ref="listScrollRef" class="kp-trash__scroll" data-testid="trash-scroll" :data-virtualized="virtual ? 'true' : 'false'" @scroll="onTrashScroll">
      <ul class="kp-trash__list" data-testid="trash-list" :style="listStyle">
        <li v-for="row in visibleRows" :key="row.item.trashId" class="kp-trash__row" :data-trash-id="row.item.trashId" :style="rowStyle(row.index)">
          <div class="kp-trash__meta">
            <strong>{{ row.item.originalRelPath }}</strong>
            <span>{{ row.item.isDir ? `文件夹 · ${row.item.childCount} 项` : '文件' }} · {{ formatBytes(row.item.sizeBytes) }} · {{ formatDate(row.item.deletedAtMs) }}</span>
          </div>
          <button type="button" :data-testid="`trash-restore-${row.item.trashId}`" :disabled="busy" @click="restore(row.item)">恢复</button>
          <button type="button" :data-testid="`trash-delete-${row.item.trashId}`" :disabled="busy" @click="pendingDelete = row.item">彻底删除</button>
        </li>
      </ul>
      <p v-if="virtual" class="kp-trash__hint" data-testid="trash-virtual-hint">共 {{ total }} 项，已启用虚拟滚动（本页渲染 {{ visibleRows.length }} / {{ items.length }} 条）</p>
    </div>
    <footer class="kp-trash__pager">
      <button type="button" data-testid="trash-prev" :disabled="page <= 1 || loading" @click="trash.load(page - 1)">上一页</button>
      <span>第 {{ page }} / {{ totalPages }} 页</span>
      <button type="button" data-testid="trash-next" :disabled="page >= totalPages || loading" @click="trash.load(page + 1)">下一页</button>
    </footer>
    <div v-if="conflict !== null" class="kp-trash__dialog" role="alertdialog" data-testid="trash-conflict">
      <p>原路径「{{ conflict.originalRelPath }}」已被占用。请选择恢复方式：</p>
      <button type="button" data-testid="trash-conflict-rename" :disabled="busy" @click="restore(conflict, 'renameNew')">恢复为新名称</button>
      <button type="button" data-testid="trash-conflict-relocate" :disabled="busy" @click="relocateOpen = true">恢复到其他位置</button>
      <button type="button" data-testid="trash-conflict-cancel" :disabled="busy" @click="conflict = null; relocateOpen = false">取消</button>
      <div v-if="relocateOpen" class="kp-trash__relocate">
        <input v-model="relocateDir" data-testid="trash-relocate-dir" placeholder="目标目录（Vault 相对路径，空=根）" aria-label="恢复目标目录">
        <button type="button" data-testid="trash-relocate-confirm" :disabled="busy" @click="chooseRelocate()">确认恢复到这里</button>
      </div>
    </div>
    <div v-if="pendingDelete !== null" class="kp-trash__dialog" role="alertdialog" data-testid="trash-confirm-delete">
      <p>彻底删除后不可恢复：「{{ pendingDelete.originalRelPath }}」</p>
      <button type="button" data-testid="trash-confirm-delete-cancel" :disabled="busy" @click="pendingDelete = null">取消</button>
      <button type="button" data-testid="trash-confirm-delete-yes" :disabled="busy" @click="confirmDelete()">确认彻底删除</button>
    </div>
    <div v-if="confirmEmpty" class="kp-trash__dialog" role="alertdialog" data-testid="trash-confirm-empty">
      <p>清空回收站会永久删除全部 {{ total }} 项，无法恢复。确定吗？</p>
      <button type="button" data-testid="trash-confirm-empty-cancel" :disabled="busy" @click="confirmEmpty = false">取消</button>
      <button type="button" data-testid="trash-confirm-empty-yes" :disabled="busy" @click="doEmpty()">确认清空</button>
    </div>
  </section>
</template>

<style scoped>
.kp-trash { display: flex; flex-direction: column; gap: 8px; height: 100%; padding: 10px; box-sizing: border-box; overflow: hidden; font-size: 13px; }
.kp-trash__scroll { flex: 1; min-height: 120px; overflow: auto; }
.kp-trash__hint { color: var(--kp-muted); font-size: 12px; margin: 4px 0; }
.kp-trash__head, .kp-trash__pager, .kp-trash__dialog, .kp-trash__row { display: flex; align-items: center; gap: 8px; }
.kp-trash__head h2 { margin: 0; font-size: 16px; } .kp-trash__meta { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.kp-trash__meta span { color: var(--kp-muted); font-size: 12px; } .kp-trash__list { margin: 0; padding: 0; list-style: none; }
.kp-trash__row { border-bottom: 1px solid var(--kp-border); padding: 6px 0; box-sizing: border-box; } .kp-trash__dialog { align-items: flex-start; flex-wrap: wrap; border: 1px solid var(--kp-border); padding: 8px; }
.kp-trash__dialog p { width: 100%; margin: 0; } .kp-trash__error { color: #b42318; margin: 0; } .kp-trash__warn { color: #7a5b00; }
.kp-trash__relocate { display: flex; gap: 6px; width: 100%; } .kp-trash__relocate input { flex: 1; }
</style>
