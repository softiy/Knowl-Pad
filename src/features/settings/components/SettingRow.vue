<script setup lang="ts">
/**
 * 设置项单行（FR-SET-01/02/07）：标签、作用域、真实控件或「默认值（未接入）」徽标 + 单项恢复默认（FR-SET-06）。
 * 控件读写走 settings store（全局 preference）或 vault_state（附件，Vault 级）；未接入项不伪装成可调控件。
 */
import { storeToRefs } from 'pinia';
import type { SettingItem } from '../catalog';
import { useSettingsStore } from '../store';
import {
  normalizeAttachmentDir, normalizeAttachmentPolicy, saveAttachmentSettings, type AttachmentPolicy,
} from '@features/attachments';
import { asKpError } from '@core/ipc/errors';

const props = defineProps<{
  item: SettingItem;
  infoValue?: string;
  policy: AttachmentPolicy;
  dir: string;
}>();
const emit = defineEmits<{
  (e: 'update:policy', value: AttachmentPolicy): void;
  (e: 'update:dir', value: string): void;
  (e: 'restore', item: SettingItem): void;
}>();

const settings = useSettingsStore();
const {
  theme, fontSize, zoom, autosaveDelayMs, showHidden, restoreLast,
  graphHops, graphThreshold, graphColorBy, graphShowOrphans, graphShowDangling,
  trashExpireDays, trashAutoExpire,
} = storeToRefs(settings);

function onThemeChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  settings.setTheme(value === 'light' || value === 'dark' ? value : 'system');
}
function onFontSize(event: Event): void { settings.setFontSize(Number((event.target as HTMLInputElement).value)); }
function onZoom(event: Event): void { settings.setZoom(Number((event.target as HTMLInputElement).value)); }
function onShowHidden(event: Event): void { void settings.setShowHidden((event.target as HTMLInputElement).checked); }
function onRestoreLast(event: Event): void { settings.setRestoreLast((event.target as HTMLInputElement).checked); }
function onAutosave(event: Event): void { settings.setAutosaveDelay(Number((event.target as HTMLInputElement).value)); }
function onGraphHops(event: Event): void { settings.setGraphHops(Number((event.target as HTMLInputElement).value)); }
function onGraphThreshold(event: Event): void { settings.setGraphThreshold(Number((event.target as HTMLInputElement).value)); }
function onGraphColorBy(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  settings.setGraphColorBy(value === 'tag' || value === 'orphan' ? value : 'folder');
}
function onGraphShowOrphans(event: Event): void { settings.setGraphShowOrphans((event.target as HTMLInputElement).checked); }
function onGraphShowDangling(event: Event): void { settings.setGraphShowDangling((event.target as HTMLInputElement).checked); }
function onTrashExpireDays(event: Event): void { settings.setTrashExpireDays(Number((event.target as HTMLInputElement).value)); }
function onTrashAutoExpire(event: Event): void { settings.setTrashAutoExpire((event.target as HTMLInputElement).checked); }

function persistAttachment(nextPolicy: AttachmentPolicy, nextDir: string): void {
  void saveAttachmentSettings({ policy: normalizeAttachmentPolicy(nextPolicy), dir: normalizeAttachmentDir(nextDir) })
    .catch((err: unknown) => { console.warn('附件设置保存失败', asKpError(err).message); });
}
function onAttachmentPolicy(event: Event): void {
  const next = normalizeAttachmentPolicy((event.target as HTMLSelectElement).value);
  emit('update:policy', next);
  persistAttachment(next, props.dir);
}
function onAttachmentDir(event: Event): void {
  const raw = (event.target as HTMLInputElement).value;
  emit('update:dir', raw);
  persistAttachment(props.policy, raw);
}
</script>

<template>
  <div class="kp-settings__row" :data-testid="`setting-${item.id}`">
    <span class="kp-settings__label">{{ item.label }}</span>
    <span v-if="item.hint" class="kp-settings__hint">{{ item.hint }}</span>
    <span class="kp-settings__scope" :title="item.scope === 'global' ? '全局（跨 Vault）' : '仅当前 Vault'">
      {{ item.scope === 'global' ? '全局' : 'Vault' }}
    </span>
    <template v-if="item.info">
      <span class="kp-settings__default" :data-testid="`setting-info-${item.id}`">{{ infoValue }}</span>
    </template>
    <template v-else-if="item.wired === 'theme'">
      <select class="kp-settings__control" data-testid="settings-theme" :value="theme" @change="onThemeChange">
        <option value="system">跟随系统</option>
        <option value="light">浅色</option>
        <option value="dark">深色</option>
      </select>
    </template>
    <template v-else-if="item.wired === 'editorFontSize'">
      <input class="kp-settings__control" data-testid="settings-font-size" type="number" min="12" max="24" :value="fontSize" @change="onFontSize">
      <span class="kp-settings__unit">px</span>
    </template>
    <template v-else-if="item.wired === 'zoomPercent'">
      <input class="kp-settings__control" data-testid="settings-zoom" type="number" min="80" max="150" step="5" :value="zoom" @change="onZoom">
      <span class="kp-settings__unit">%</span>
    </template>
    <template v-else-if="item.wired === 'showHidden'">
      <input class="kp-settings__control" data-testid="settings-show-hidden" type="checkbox" :checked="showHidden" @change="onShowHidden">
    </template>
    <template v-else-if="item.wired === 'restoreLast'">
      <input class="kp-settings__control" data-testid="settings-restore-last" type="checkbox" :checked="restoreLast" @change="onRestoreLast">
    </template>
    <template v-else-if="item.wired === 'autosaveDelayMs'">
      <input class="kp-settings__control" data-testid="settings-autosave" type="number" min="500" max="5000" step="100" :value="autosaveDelayMs" @change="onAutosave">
      <span class="kp-settings__unit">ms</span>
    </template>
    <template v-else-if="item.wired === 'attachmentPolicy'">
      <select class="kp-settings__control" data-testid="settings-attachment-policy" :value="policy" @change="onAttachmentPolicy">
        <option value="sameDir">与笔记同目录</option>
        <option value="vaultRoot">Vault 根目录下的统一目录</option>
        <option value="noteAssets">笔记同级 .assets 目录</option>
      </select>
    </template>
    <template v-else-if="item.wired === 'attachmentDir'">
      <input class="kp-settings__control" data-testid="settings-attachment-dir" :value="dir" @change="onAttachmentDir">
    </template>
    <template v-else-if="item.wired === 'graphHops'">
      <input class="kp-settings__control" data-testid="settings-graph-hops" type="number" min="1" max="6" :value="graphHops" @change="onGraphHops">
    </template>
    <template v-else-if="item.wired === 'graphThreshold'">
      <input class="kp-settings__control" data-testid="settings-graph-threshold" type="number" min="1" max="100000" :value="graphThreshold" @change="onGraphThreshold">
    </template>
    <template v-else-if="item.wired === 'graphColorBy'">
      <select class="kp-settings__control" data-testid="settings-graph-color" :value="graphColorBy" @change="onGraphColorBy">
        <option value="folder">文件夹</option><option value="tag">标签</option><option value="orphan">是否孤立</option>
      </select>
    </template>
    <template v-else-if="item.wired === 'graphShowOrphans'">
      <input class="kp-settings__control" data-testid="settings-graph-show-orphans" type="checkbox" :checked="graphShowOrphans" @change="onGraphShowOrphans">
    </template>
    <template v-else-if="item.wired === 'graphShowDangling'">
      <input class="kp-settings__control" data-testid="settings-graph-show-dangling" type="checkbox" :checked="graphShowDangling" @change="onGraphShowDangling">
    </template>
    <template v-else-if="item.wired === 'trashExpireDays'">
      <input class="kp-settings__control" data-testid="settings-trash-expire-days" type="number" min="1" max="3650" :value="trashExpireDays" @change="onTrashExpireDays">
      <span class="kp-settings__unit">天</span>
    </template>
    <template v-else-if="item.wired === 'trashAutoExpire'">
      <input class="kp-settings__control" data-testid="settings-trash-auto-expire" type="checkbox" :checked="trashAutoExpire" @change="onTrashAutoExpire">
    </template>
    <template v-else>
      <span class="kp-settings__default" :data-testid="`setting-default-${item.id}`">默认值：{{ item.defaultText }}</span>
      <span class="kp-settings__badge">默认值（未接入）</span>
    </template>
    <button
      v-if="item.wired"
      type="button"
      class="kp-settings__reset"
      :data-testid="`setting-restore-${item.id}`"
      :title="`把「${item.label}」恢复为默认值：${item.defaultText}`"
      @click="emit('restore', item)"
    >
      恢复默认
    </button>
  </div>
</template>

<style scoped>
.kp-settings__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 4px 0; font-size: 13px; border-bottom: 1px dashed var(--kp-border); }
.kp-settings__label { flex: 1; min-width: 140px; }
.kp-settings__hint { font-size: 10px; color: var(--kp-muted); }
.kp-settings__scope { font-size: 11px; color: var(--kp-muted); }
.kp-settings__control { width: 96px; font-size: 12px; }
.kp-settings__unit { font-size: 11px; color: var(--kp-muted); }
.kp-settings__default { font-size: 12px; color: var(--kp-muted); }
.kp-settings__badge { font-size: 10px; color: var(--kp-muted); border: 1px solid var(--kp-border); border-radius: 3px; padding: 0 4px; }
.kp-settings__reset { font-size: 11px; padding: 1px 6px; cursor: pointer; }
</style>
