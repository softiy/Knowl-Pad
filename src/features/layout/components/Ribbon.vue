<script setup lang="ts">
/**
 * Ribbon（FR-LAYOUT-02）：只放**真实存在**的入口 —— 文件树、搜索、标签、设置。
 * 图谱入口由 M6 交付；回收站入口由 M7（D-68 / D-50）接入真实视图。
 *
 * 三个开关都按「已打开」高亮（aria-pressed）：搜索/标签是**开关**（再点一次关闭），
 * 右侧面板按钮 ▥ 只在反链可见时高亮 —— 三者在同一时刻至多一个可见（单右栏 dock）。
 */
const props = defineProps<{
  collapsed: boolean;
  rightPanelVisible: boolean;
  /** 搜索面板当前是否打开（用于 aria-pressed 与「再点一次关闭」的可感知状态）。 */
  searchOpen?: boolean;
  /** 标签面板当前是否打开。 */
  tagsOpen?: boolean;
  /** 图谱视图当前是否可见（FR-LAYOUT-02 的图谱入口）。 */
  graphOpen?: boolean;
  /** 回收站视图当前是否可见（FR-LAYOUT-02 的回收站入口）。 */
  trashOpen?: boolean;
}>();
const emit = defineEmits<{
  toggleSidebar: [];
  search: [];
  tags: [];
  graph: [];
  trash: [];
  settings: [];
  toggleRight: [];
}>();
</script>

<template>
  <nav class="kp-ribbon" data-testid="ribbon" aria-label="快速入口">
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-files" :aria-pressed="!props.collapsed" title="文件树（折叠/展开左侧栏）" @click="emit('toggleSidebar')">▤</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-search" :aria-pressed="props.searchOpen === true" title="搜索（Mod+Shift+F；再点一次关闭）" @click="emit('search')">⌕</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-tags" :aria-pressed="props.tagsOpen === true" title="标签（Mod+Shift+T；再点一次关闭）" @click="emit('tags')">＃</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-graph" :aria-pressed="props.graphOpen === true" title="知识图谱（再点一次关闭）" @click="emit('graph')">◈</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-trash" :aria-pressed="props.trashOpen === true" title="回收站" @click="emit('trash')">♻</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-right" :aria-pressed="props.rightPanelVisible" title="右侧面板（反链；再点一次关闭）" @click="emit('toggleRight')">▥</button>
    <button type="button" class="kp-ribbon__btn" data-testid="ribbon-settings" title="设置" @click="emit('settings')">⚙</button>
  </nav>
</template>

<style scoped>
.kp-ribbon { width: 40px; flex: 0 0 40px; display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 0; border-right: 1px solid var(--kp-border); background: var(--kp-bg); }
.kp-ribbon__btn { width: 28px; height: 28px; font-size: 14px; line-height: 1; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--kp-fg); cursor: pointer; }
.kp-ribbon__btn:hover { background: var(--kp-accent-weak); }
.kp-ribbon__btn[aria-pressed='true'] { border-color: var(--kp-border); background: var(--kp-accent-weak); }
</style>
