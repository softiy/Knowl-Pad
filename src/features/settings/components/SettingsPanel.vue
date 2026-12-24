<script setup lang="ts">
/**
 * 设置面板（FR-SET-01/02/07；FR-SET-24：**不**提供自定义 CSS 注入）。
 *
 * 分类与顺序逐条来自 PRD §4.11.3（catalog.ts）；本轮真正接上行为的是四项：
 * 主题、编辑器字号、界面缩放、自动保存防抖 —— 其余显示默认值并明确标注「默认值（未接入）」，
 * 不把不可调的项做成看起来能调的控件（R-15 同族：不静默假装）。
 */
import { computed, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { SETTING_CATEGORIES, itemsOf, type SettingItem } from '../catalog';
import { useSettingsStore } from '../store';
import { systemInfo, type SystemInfo } from '@core/ipc/commands';
import { asKpError } from '@core/ipc/errors';
import {
  loadAttachmentSettings, normalizeAttachmentDir, normalizeAttachmentPolicy, saveAttachmentSettings,
  type AttachmentPolicy,
} from '@features/attachments';

const settings = useSettingsStore();
const {
  isOpen, theme, fontSize, zoom, autosaveDelayMs, showHidden,
  graphHops, graphThreshold, graphColorBy, graphShowOrphans, graphShowDangling,
  trashExpireDays, trashAutoExpire,
} = storeToRefs(settings);

/** 「关于」只读信息：打开面板时取一次 system_info；失败回退 catalog 默认文本（不阻塞设置页）。 */
const system = ref<SystemInfo | null>(null);
const attachmentPolicy = ref<AttachmentPolicy>('sameDir');
const attachmentDir = ref('attachments');
watch(isOpen, async (open) => {
  if (!open) return;
  if (system.value === null) {
    try { system.value = await systemInfo(); } catch (err) { console.warn('系统信息读取失败（关于页使用默认值）', asKpError(err).message); }
  }
  const saved = await loadAttachmentSettings();
  attachmentPolicy.value = saved.policy; attachmentDir.value = saved.dir;
}, { immediate: true });

const categories = computed(() => SETTING_CATEGORIES.map((name) => ({ name, items: itemsOf(name) })));

/** 「关于」只读信息：运行时值优先，未取到（或非运行时项）回退 catalog 的静态文本。 */
function infoText(item: SettingItem): string {
  if (item.info === 'version') return system.value?.version ?? item.defaultText;
  if (item.info === 'platform') return system.value ? `${system.value.platform} / ${system.value.arch}` : item.defaultText;
  return item.defaultText;
}

function onThemeChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  settings.setTheme(value === 'light' || value === 'dark' ? value : 'system');
}
function onFontSize(event: Event): void {
  settings.setFontSize(Number((event.target as HTMLInputElement).value));
}
function onZoom(event: Event): void {
  settings.setZoom(Number((event.target as HTMLInputElement).value));
}
function onShowHidden(event: Event): void {
  void settings.setShowHidden((event.target as HTMLInputElement).checked);
}
function onAutosave(event: Event): void {
  settings.setAutosaveDelay(Number((event.target as HTMLInputElement).value));
}
function onGraphHops(event: Event): void { settings.setGraphHops(Number((event.target as HTMLInputElement).value)); }
function onGraphThreshold(event: Event): void { settings.setGraphThreshold(Number((event.target as HTMLInputElement).value)); }
function onGraphColorBy(event: Event): void {
  const v = (event.target as HTMLSelectElement).value;
  settings.setGraphColorBy(v === 'tag' || v === 'orphan' ? v : 'folder');
}
function onGraphShowOrphans(event: Event): void { settings.setGraphShowOrphans((event.target as HTMLInputElement).checked); }
function onGraphShowDangling(event: Event): void { settings.setGraphShowDangling((event.target as HTMLInputElement).checked); }
function onTrashExpireDays(event: Event): void { settings.setTrashExpireDays(Number((event.target as HTMLInputElement).value)); }
function onTrashAutoExpire(event: Event): void { settings.setTrashAutoExpire((event.target as HTMLInputElement).checked); }
function persistAttachment(): void {
  void saveAttachmentSettings({ policy: attachmentPolicy.value, dir: normalizeAttachmentDir(attachmentDir.value) })
    .catch((err: unknown) => { console.warn('附件设置保存失败', asKpError(err).message); });
}
function onAttachmentPolicy(event: Event): void {
  attachmentPolicy.value = normalizeAttachmentPolicy((event.target as HTMLSelectElement).value); persistAttachment();
}
function onAttachmentDir(event: Event): void {
  attachmentDir.value = (event.target as HTMLInputElement).value; persistAttachment();
}
</script>

<template>
  <div v-if="isOpen" class="kp-settings" data-testid="settings" @mousedown.self="settings.close()">
    <section class="kp-settings__panel" role="dialog" aria-modal="true" aria-label="设置">
      <header class="kp-settings__head">
        <h2 class="kp-settings__title">设置</h2>
        <button type="button" class="kp-settings__close" data-testid="settings-close" @click="settings.close()">关闭</button>
      </header>
      <div class="kp-settings__body">
        <section v-for="group in categories" :key="group.name" class="kp-settings__group" :data-testid="`settings-group-${group.name}`">
          <h3 class="kp-settings__group-title">{{ group.name }}</h3>
          <div v-for="item in group.items" :key="item.id" class="kp-settings__row" :data-testid="`setting-${item.id}`">
            <span class="kp-settings__label">{{ item.label }}</span>
            <span class="kp-settings__scope" :title="item.scope === 'global' ? '全局（跨 Vault）' : '仅当前 Vault'">
              {{ item.scope === 'global' ? '全局' : 'Vault' }}
            </span>
            <template v-if="item.info">
              <span class="kp-settings__default" :data-testid="`setting-info-${item.id}`">{{ infoText(item) }}</span>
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
            <template v-else-if="item.wired === 'autosaveDelayMs'">
              <input class="kp-settings__control" data-testid="settings-autosave" type="number" min="500" max="5000" step="100" :value="autosaveDelayMs" @change="onAutosave">
              <span class="kp-settings__unit">ms</span>
            </template>
            <template v-else-if="item.wired === 'attachmentPolicy'">
              <select class="kp-settings__control" data-testid="settings-attachment-policy" :value="attachmentPolicy" @change="onAttachmentPolicy">
                <option value="sameDir">与笔记同目录</option>
                <option value="vaultRoot">Vault 根目录下的统一目录</option>
                <option value="noteAssets">笔记同级 .assets 目录</option>
              </select>
            </template>
            <template v-else-if="item.wired === 'attachmentDir'">
              <input class="kp-settings__control" data-testid="settings-attachment-dir" :value="attachmentDir" @change="onAttachmentDir">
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
          </div>
        </section>
      </div>
      <footer class="kp-settings__foot">
        主题与外观即时生效（FR-SET-07）；作用域「全局」写 preference 表（500ms 防抖批量）。
      </footer>
    </section>
  </div>
</template>

<style scoped>
.kp-settings { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: stretch; justify-content: flex-end; background: rgba(0, 0, 0, 0.35); }
.kp-settings__panel { width: min(560px, 96vw); display: flex; flex-direction: column; background: var(--kp-bg); color: var(--kp-fg); border-left: 1px solid var(--kp-border); }
.kp-settings__head { display: flex; align-items: center; padding: 10px 14px; border-bottom: 1px solid var(--kp-border); }
.kp-settings__title { margin: 0; font-size: 15px; flex: 1; }
.kp-settings__close { font-size: 12px; }
.kp-settings__body { flex: 1; overflow-y: auto; padding: 8px 14px; }
.kp-settings__group { margin: 10px 0 16px; }
.kp-settings__group-title { margin: 0 0 6px; font-size: 12px; text-transform: none; color: var(--kp-muted); }
.kp-settings__row { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 13px; border-bottom: 1px dashed var(--kp-border); }
.kp-settings__label { flex: 1; }
.kp-settings__scope { font-size: 11px; color: var(--kp-muted); }
.kp-settings__control { width: 96px; font-size: 12px; }
.kp-settings__unit { font-size: 11px; color: var(--kp-muted); }
.kp-settings__default { font-size: 12px; color: var(--kp-muted); }
.kp-settings__badge { font-size: 10px; color: var(--kp-muted); border: 1px solid var(--kp-border); border-radius: 3px; padding: 0 4px; }
.kp-settings__foot { padding: 8px 14px; font-size: 11px; color: var(--kp-muted); border-top: 1px solid var(--kp-border); }
</style>
