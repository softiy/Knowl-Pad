<script setup lang="ts">
/**
 * 设置面板（FR-SET-01/02/05/06/07/08；FR-VAULT-06；FR-SET-24：**不**提供自定义 CSS 注入）。
 *
 * 分类与顺序逐条来自 PRD §4.11.3（catalog.ts）；单行控件在 SettingRow，导入导出在 SettingsTransfer，
 * 「本地数据」危险操作（FR-SIG-04）在 LocalDataSection。未接入项只显示默认值 + 「默认值（未接入）」徽标，
 * 不把不可调的项做成看起来能调的控件（R-15 同族：不静默假装）。
 */
import { computed, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { SETTING_CATEGORIES, SETTING_ITEMS, type SettingItem } from '../catalog';
import { filterSettingCategories } from '../search';
import { useSettingsStore } from '../store';
import SettingRow from './SettingRow.vue';
import SettingsTransfer from './SettingsTransfer.vue';
import LocalDataSection from './LocalDataSection.vue';
import { systemInfo, type SystemInfo } from '@core/ipc/commands';
import { asKpError } from '@core/ipc/errors';
import {
  DEFAULT_ATTACHMENT_DIR, DEFAULT_ATTACHMENT_POLICY, loadAttachmentSettings, normalizeAttachmentDir,
  saveAttachmentSettings, type AttachmentPolicy,
} from '@features/attachments';

const settings = useSettingsStore();
const { isOpen } = storeToRefs(settings);

/** 「关于」只读信息：打开面板时取一次 system_info；失败回退 catalog 默认文本（不阻塞设置页）。 */
const system = ref<SystemInfo | null>(null);
const attachmentPolicy = ref<AttachmentPolicy>(DEFAULT_ATTACHMENT_POLICY);
const attachmentDir = ref(DEFAULT_ATTACHMENT_DIR);
const query = ref('');
const confirmResetAll = ref(false);
const resettingAll = ref(false);
const actionNotice = ref<string | null>(null);
const actionError = ref<string | null>(null);

watch(isOpen, async (open) => {
  if (!open) {
    query.value = '';
    confirmResetAll.value = false;
    actionNotice.value = null;
    actionError.value = null;
    return;
  }
  if (system.value === null) {
    try { system.value = await systemInfo(); } catch (err) { console.warn('系统信息读取失败（关于页使用默认值）', asKpError(err).message); }
  }
  const saved = await loadAttachmentSettings();
  attachmentPolicy.value = saved.policy;
  attachmentDir.value = saved.dir;
}, { immediate: true });

const groups = computed(() => filterSettingCategories(SETTING_CATEGORIES, SETTING_ITEMS, query.value));
const visibleGroups = computed(() => groups.value.filter((group) => group.items.length > 0));
const hasNoResults = computed(() => visibleGroups.value.length === 0);

/** 「关于」只读信息：运行时值优先，未取到（或非运行时项）回退 catalog 的静态文本。 */
function infoText(item: SettingItem): string {
  if (item.info === 'version') return system.value?.version ?? item.defaultText;
  if (item.info === 'platform') return system.value ? `${system.value.platform} / ${system.value.arch}` : item.defaultText;
  return item.defaultText;
}

function onSearchClear(): void { query.value = ''; }
function cancelResetAll(): void { confirmResetAll.value = false; }

async function saveAttachmentDefaults(kind: 'policy' | 'dir'): Promise<void> {
  if (kind === 'policy') attachmentPolicy.value = DEFAULT_ATTACHMENT_POLICY;
  else attachmentDir.value = DEFAULT_ATTACHMENT_DIR;
  await saveAttachmentSettings({
    policy: attachmentPolicy.value,
    dir: normalizeAttachmentDir(attachmentDir.value),
  });
}

/** 单项恢复默认（FR-SET-06）：附件属 vault_state，由面板保存；其余走 store.restoreDefault。 */
async function onRestore(item: SettingItem): Promise<void> {
  const wired = item.wired;
  if (!wired) return;
  actionNotice.value = null;
  actionError.value = null;
  try {
    if (wired === 'attachmentPolicy') await saveAttachmentDefaults('policy');
    else if (wired === 'attachmentDir') await saveAttachmentDefaults('dir');
    else await settings.restoreDefault(wired);
    actionNotice.value = `「${item.label}」已恢复默认值。`;
  } catch (err) {
    actionError.value = `恢复「${item.label}」失败：${asKpError(err).message}`;
  }
}
function onRowRestore(item: SettingItem): void { void onRestore(item); }

/** 全部恢复默认（FR-SET-06）：二次确认后才执行；恢复所有已接入/可编辑项，未接入项与无关偏好不动。 */
async function doResetAll(): Promise<void> {
  resettingAll.value = true;
  actionNotice.value = null;
  actionError.value = null;
  try {
    await settings.restoreAllDefaults();
    attachmentPolicy.value = DEFAULT_ATTACHMENT_POLICY;
    attachmentDir.value = DEFAULT_ATTACHMENT_DIR;
    await saveAttachmentSettings({ policy: attachmentPolicy.value, dir: attachmentDir.value });
    confirmResetAll.value = false;
    actionNotice.value = '已把全部已接入的可编辑设置恢复为默认值并保存；未接入项与无关偏好未改动。';
  } catch (err) {
    actionError.value = '全部恢复默认失败：' + asKpError(err).message;
  } finally {
    resettingAll.value = false;
  }
}
function onConfirmResetAll(): void { void doResetAll(); }
</script>

<template>
  <div v-if="isOpen" class="kp-settings" data-testid="settings" @mousedown.self="settings.close()">
    <section class="kp-settings__panel" role="dialog" aria-modal="true" aria-label="设置">
      <header class="kp-settings__head">
        <h2 class="kp-settings__title">设置</h2>
        <button type="button" class="kp-settings__close" data-testid="settings-close" @click="settings.close()">关闭</button>
      </header>
      <div class="kp-settings__body">
        <div class="kp-settings__search">
          <input v-model="query" class="kp-settings__search-input" data-testid="settings-search" type="search" placeholder="搜索设置（标签 / 键名 / 分类）" aria-label="搜索设置">
          <button v-if="query.length > 0" type="button" data-testid="settings-search-clear" @click="onSearchClear">清空</button>
        </div>
        <SettingsTransfer />
        <div class="kp-settings__bulk">
          <button type="button" data-testid="settings-reset-all" :disabled="resettingAll" @click="confirmResetAll = true">全部恢复默认</button>
          <span class="kp-settings__muted">仅恢复已接入的可编辑项；未接入项不受影响。</span>
        </div>
        <div v-if="confirmResetAll" class="kp-settings__confirm" data-testid="settings-reset-all-confirm" role="alertdialog" aria-label="确认全部恢复默认">
          <p>将把全部已接入的可编辑设置恢复为默认值并立即生效（主题、字号、缩放、自动保存、图谱、回收站、启动恢复、显示隐藏文件、附件策略与目录）；标注「默认值（未接入）」的项不受影响。确定继续吗？</p>
          <button type="button" data-testid="settings-reset-all-cancel" :disabled="resettingAll" @click="cancelResetAll">取消</button>
          <button type="button" data-testid="settings-reset-all-yes" :disabled="resettingAll" @click="onConfirmResetAll">{{ resettingAll ? '正在恢复…' : '确认恢复默认' }}</button>
        </div>
        <p v-if="actionNotice" class="kp-settings__ok" data-testid="settings-action-notice" role="status">{{ actionNotice }}</p>
        <p v-if="actionError" class="kp-settings__error" data-testid="settings-action-error" role="alert">{{ actionError }}</p>
        <p v-if="hasNoResults" class="kp-settings__empty" data-testid="settings-search-empty" role="status">没有匹配的设置项。请尝试其他关键词，或清空搜索以恢复全部设置。</p>
        <section v-for="group in visibleGroups" :key="group.name" class="kp-settings__group" :data-testid="`settings-group-${group.name}`">
          <h3 class="kp-settings__group-title">{{ group.name }}</h3>
          <SettingRow
            v-for="item in group.items"
            :key="item.id"
            v-model:policy="attachmentPolicy"
            v-model:dir="attachmentDir"
            :item="item"
            :info-value="infoText(item)"
            @restore="onRowRestore"
          />
        </section>
        <LocalDataSection />
      </div>
      <footer class="kp-settings__foot">
        主题与外观即时生效（FR-SET-07）；全局设置写 preference 表（500ms 防抖批量），Vault 级设置写 vault_state。搜索框按标签 / 键名 / 分类过滤设置项。
      </footer>
    </section>
  </div>
</template>

<style scoped>
.kp-settings { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: stretch; justify-content: flex-end; background: rgba(0, 0, 0, 0.35); }
.kp-settings__panel { width: min(620px, 96vw); display: flex; flex-direction: column; background: var(--kp-bg); color: var(--kp-fg); border-left: 1px solid var(--kp-border); }
.kp-settings__head { display: flex; align-items: center; padding: 10px 14px; border-bottom: 1px solid var(--kp-border); }
.kp-settings__title { margin: 0; font-size: 15px; flex: 1; }
.kp-settings__close { font-size: 12px; }
.kp-settings__body { flex: 1; overflow-y: auto; padding: 8px 14px; }
.kp-settings__search { display: flex; gap: 6px; margin: 6px 0; }
.kp-settings__search-input { flex: 1; min-width: 0; font-size: 12px; }
.kp-settings__bulk { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0; }
.kp-settings__muted { font-size: 11px; color: var(--kp-muted); }
.kp-settings__confirm { margin: 6px 0; padding: 8px; border: 1px dashed var(--kp-accent, #1565c0); border-radius: 4px; font-size: 12px; }
.kp-settings__confirm p { margin: 0 0 6px; }
.kp-settings__ok { margin: 4px 0; font-size: 12px; color: #1b5e20; }
.kp-settings__error { margin: 4px 0; font-size: 12px; color: #b00020; }
.kp-settings__empty { margin: 10px 0; font-size: 12px; color: var(--kp-muted); }
.kp-settings__group { margin: 10px 0 16px; }
.kp-settings__group-title { margin: 0 0 6px; font-size: 12px; text-transform: none; color: var(--kp-muted); }
.kp-settings__foot { padding: 8px 14px; font-size: 11px; color: var(--kp-muted); border-top: 1px solid var(--kp-border); }
</style>
