<script setup lang="ts">
/**
 * 本地数据 / 危险操作（FR-SIG-04；P0-10）：
 * ① 明确警示删除整个 `.knowlpad/` 会永久丢失回收站实体与备份且不可恢复；
 * ② 显示准确待删计数（internal_data_preview：回收站条目 / 备份条目 / 合计）；
 * ③ 二次确认后调用 internal_data_reset（后端负责关库→删除→重建/重开），成功后更新 vault store 并通知布局层刷新；
 * ④ 失败可见（R-15）；未点「确认删除并重建」前绝不调用删除命令。
 */
import { onMounted, ref } from 'vue';
import { asKpError } from '@core/ipc/errors';
import { internalDataPreview, internalDataReset, type InternalDataPreview } from '@core/ipc/internalDataCommands';
import { useVaultStore } from '@features/vault';
import { emitInternalDataReset } from '../localData';

const vault = useVaultStore();
const preview = ref<InternalDataPreview | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
const confirming = ref(false);
const resetting = ref(false);
const resetError = ref<string | null>(null);
const resetNotice = ref<string | null>(null);

async function loadPreview(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    preview.value = await internalDataPreview();
  } catch (err) {
    // 失败时不保留旧计数：待删条目数必须准确，宁可隐藏并显示错误，也不展示可能过期的数字。
    preview.value = null;
    loadError.value = asKpError(err).message;
  } finally {
    loading.value = false;
  }
}

onMounted(() => { void loadPreview(); });
function reload(): void { void loadPreview(); }

function openConfirm(): void {
  resetError.value = null;
  resetNotice.value = null;
  confirming.value = true;
}
function cancelConfirm(): void {
  if (resetting.value) return;
  confirming.value = false;
}

async function doReset(): Promise<void> {
  if (preview.value === null || resetting.value) return;
  resetting.value = true;
  resetError.value = null;
  resetNotice.value = null;
  try {
    const info = await internalDataReset();
    vault.current = info;
    if (typeof vault.refresh === 'function') await vault.refresh();
    emitInternalDataReset(info);
    confirming.value = false;
    resetNotice.value = '已删除并重建本地数据：回收站与备份已清空，索引将重新生成；笔记正文未受影响。';
    await loadPreview();
  } catch (err) {
    resetError.value = '删除并重建失败：' + asKpError(err).message + '。请确认没有其他程序占用本地文件后重试。';
  } finally {
    resetting.value = false;
  }
}
function onConfirmReset(): void { void doReset(); }
</script>

<template>
  <section class="kp-local" data-testid="settings-local-data">
    <h3 class="kp-local__title">本地数据（危险操作）</h3>
    <p class="kp-local__warning" data-testid="local-data-warning">
      ⚠️ 删除整个 <code>.knowlpad/</code> 目录会<b>永久丢失</b>当前回收站条目（含实体文件）与备份，且<b>不可恢复</b>；笔记正文（Markdown 文件）不受影响，但索引与回收站清单会被删除并重建。
      <template v-if="preview">当前待删：回收站 {{ preview.trashItems }} 项、备份 {{ preview.backupEntries }} 项（合计 {{ preview.totalEntries }} 项）。</template>
    </p>
    <div v-if="preview" class="kp-local__counts" data-testid="local-data-counts">
      <span data-testid="local-data-trash">回收站条目：{{ preview.trashItems }} 项</span>
      <span data-testid="local-data-backup">备份条目：{{ preview.backupEntries }} 项</span>
      <span data-testid="local-data-total">合计待删：{{ preview.totalEntries }} 项</span>
    </div>
    <p v-if="loading && preview === null" class="kp-local__muted" data-testid="local-data-loading">正在统计待删除条目…</p>
    <p v-if="loadError" class="kp-local__error" data-testid="local-data-error" role="alert">无法读取本地数据计数：{{ loadError }}</p>
    <div class="kp-local__actions">
      <button type="button" data-testid="local-data-refresh" :disabled="loading || resetting" @click="reload">刷新计数</button>
      <button type="button" class="kp-local__danger" data-testid="local-data-reset-open" :disabled="preview === null || loading || resetting" @click="openConfirm">删除本地数据并重建…</button>
    </div>
    <div v-if="confirming && preview" class="kp-local__confirm" data-testid="local-data-confirm" role="alertdialog" aria-label="确认删除本地数据">
      <p><b>二次确认：</b>将永久删除整个 <code>.knowlpad/</code> 目录，其中当前待删：</p>
      <ul>
        <li>回收站条目：<b data-testid="local-data-confirm-trash">{{ preview.trashItems }}</b> 项（实体文件一并删除）</li>
        <li>备份条目：<b data-testid="local-data-confirm-backup">{{ preview.backupEntries }}</b> 项</li>
        <li>合计：<b data-testid="local-data-confirm-total">{{ preview.totalEntries }}</b> 项</li>
      </ul>
      <p>回收站与备份将永久丢失、不可恢复；确认后将重新创建 .knowlpad/ 并重建索引。笔记正文（Markdown 文件）不受影响。</p>
      <div class="kp-local__actions">
        <button type="button" data-testid="local-data-reset-cancel" :disabled="resetting" @click="cancelConfirm">取消</button>
        <button type="button" class="kp-local__danger" data-testid="local-data-reset-confirm" :disabled="resetting" @click="onConfirmReset">
          {{ resetting ? '正在删除并重建…' : '确认删除并重建' }}
        </button>
      </div>
    </div>
    <p v-if="resetError" class="kp-local__error" data-testid="local-data-reset-error" role="alert">{{ resetError }}</p>
    <p v-if="resetNotice" class="kp-local__ok" data-testid="local-data-reset-success" role="status">{{ resetNotice }}</p>
  </section>
</template>

<style scoped>
.kp-local { margin: 14px 0 10px; padding: 10px; border: 1px solid #e0a800; border-radius: 4px; background: rgba(255, 193, 7, 0.06); font-size: 12px; }
.kp-local__title { margin: 0 0 6px; font-size: 13px; }
.kp-local__warning { margin: 0 0 8px; line-height: 1.6; }
.kp-local__counts { display: flex; gap: 12px; flex-wrap: wrap; margin: 4px 0 8px; font-size: 12px; }
.kp-local__actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
.kp-local__danger { color: #b00020; border: 1px solid #b00020; background: transparent; border-radius: 3px; padding: 2px 8px; cursor: pointer; }
.kp-local__danger:disabled { opacity: 0.5; cursor: not-allowed; }
.kp-local__confirm { margin-top: 8px; padding: 8px; border: 1px dashed #b00020; border-radius: 4px; }
.kp-local__confirm ul { margin: 4px 0; padding-left: 20px; }
.kp-local__muted { color: var(--kp-muted); margin: 4px 0; }
.kp-local__error { color: #b00020; margin: 4px 0; }
.kp-local__ok { color: #1b5e20; margin: 4px 0; }
</style>
