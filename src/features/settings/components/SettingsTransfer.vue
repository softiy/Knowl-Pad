<script setup lang="ts">
/**
 * 设置导出 / 导入（FR-SET-08；P1-01）：导出当前快照为 JSON（Blob 下载 + 可复制文本），导入校验后应用并落盘。
 * 不引入任何新的 Tauri 文件权限：导出走浏览器下载/复制，导入走 <input type=file> 读取本地文本。
 */
import { ref } from 'vue';
import { asKpError } from '@core/ipc/errors';
import { useSettingsStore } from '../store';
import {
  parseSettingsImport, serializeSettingsExport,
} from '../transfer';
import { readFileText, settingsExportFileName, triggerJsonDownload } from '../transferIo';

const settings = useSettingsStore();
const exportJson = ref('');
const pasteText = ref('');
const message = ref<string | null>(null);
const error = ref<string | null>(null);
const exportArea = ref<HTMLTextAreaElement | null>(null);

function setError(text: string): void { error.value = text; message.value = null; }
function setMessage(text: string): void { message.value = text; error.value = null; }

function onExport(): void {
  error.value = null;
  message.value = null;
  try {
    const snapshot = settings.exportSettings();
    exportJson.value = serializeSettingsExport(snapshot);
    const count = Object.keys(snapshot.settings).length;
    const downloaded = triggerJsonDownload(settingsExportFileName(), exportJson.value);
    message.value = downloaded
      ? `已导出设置 JSON（${count} 项可迁移设置）。`
      : `已生成设置 JSON（${count} 项可迁移设置）；当前环境未触发下载，请复制下方文本保存。`;
  } catch (err) {
    setError('导出设置失败：' + asKpError(err).message);
  }
}

function importFromText(text: string, source: string): void {
  const result = parseSettingsImport(text);
  if (!result.ok) { setError(result.error); return; }
  try {
    settings.applyTransferValues(result.values);
    setMessage(`已从${source}导入 ${result.keys.length} 项设置并立即生效。`);
  } catch (err) {
    setError('导入设置失败：' + asKpError(err).message);
  }
}

async function importFile(file: File): Promise<void> {
  try {
    const text = await readFileText(file);
    importFromText(text, '文件');
  } catch (err) {
    setError('读取设置文件失败：' + asKpError(err).message);
  }
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  void importFile(file);
}

function onImportText(): void {
  if (pasteText.value.trim().length === 0) {
    setError('请先粘贴设置 JSON 文本，或选择要导入的 JSON 文件。');
    return;
  }
  importFromText(pasteText.value, '文本');
}

async function copyExportJson(): Promise<void> {
  if (exportJson.value.length === 0) return;
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      setError('当前环境不支持一键复制，请手动选择下方 JSON 文本复制。');
      return;
    }
    await navigator.clipboard.writeText(exportJson.value);
    setMessage('已复制设置 JSON 到剪贴板。');
  } catch (err) {
    setError('复制失败，请手动选择下方 JSON 文本复制：' + asKpError(err).message);
  }
}
function onCopy(): void { void copyExportJson(); }
function onExportFocus(): void { exportArea.value?.select(); }
</script>

<template>
  <div class="kp-transfer" data-testid="settings-transfer">
    <div class="kp-transfer__row">
      <button type="button" data-testid="settings-export" @click="onExport">导出设置 JSON</button>
      <label class="kp-transfer__file">
        导入 JSON 文件
        <input data-testid="settings-import-file" type="file" accept=".json,application/json" @change="onFileChange">
      </label>
    </div>
    <p class="kp-transfer__hint">
      仅导出/导入已接入的全局设置（主题、外观、自动保存、图谱、回收站、启动恢复）；不含 Vault 级设置与无关偏好。导入校验格式、白名单与类型，非法文件整份拒绝。
    </p>
    <div class="kp-transfer__paste">
      <textarea v-model="pasteText" data-testid="settings-import-text" rows="3" placeholder="或粘贴设置 JSON 文本…" aria-label="设置 JSON 文本" />
      <button type="button" data-testid="settings-import-apply" @click="onImportText">导入文本</button>
    </div>
    <p v-if="message" class="kp-transfer__ok" data-testid="settings-transfer-message" role="status">{{ message }}</p>
    <p v-if="error" class="kp-transfer__error" data-testid="settings-import-error" role="alert">{{ error }}</p>
    <div v-if="exportJson" class="kp-transfer__exported">
      <p class="kp-transfer__hint">若未自动下载，可复制以下 JSON 保存（仅含可迁移设置）：</p>
      <textarea ref="exportArea" class="kp-transfer__json" data-testid="settings-export-json" readonly rows="6" :value="exportJson" aria-label="导出的设置 JSON" @focus="onExportFocus" />
      <button type="button" data-testid="settings-export-copy" @click="onCopy">复制 JSON</button>
    </div>
  </div>
</template>

<style scoped>
.kp-transfer { margin: 6px 0 10px; padding: 8px; border: 1px solid var(--kp-border); border-radius: 4px; font-size: 12px; }
.kp-transfer__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.kp-transfer__file { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
.kp-transfer__file input { max-width: 180px; font-size: 11px; }
.kp-transfer__hint { margin: 6px 0; font-size: 11px; color: var(--kp-muted); }
.kp-transfer__paste { display: flex; gap: 6px; align-items: flex-start; }
.kp-transfer__paste textarea { flex: 1; min-width: 0; font-size: 11px; font-family: monospace; }
.kp-transfer__exported { margin-top: 6px; }
.kp-transfer__json { width: 100%; box-sizing: border-box; font-size: 11px; font-family: monospace; }
.kp-transfer__ok { margin: 4px 0; color: #1b5e20; }
.kp-transfer__error { margin: 4px 0; color: #b00020; }
</style>
