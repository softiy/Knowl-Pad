<script setup lang="ts">
// 图谱视图外壳（M6 批次 2/3）：筛选/降级/搜索；cytoscape 隔离在 GraphCanvas。
import { computed, nextTick, ref } from 'vue';
import { storeToRefs } from 'pinia';
import GraphCanvas from './GraphCanvas.vue';
import { buildLegend } from '../logic';
import { useGraphStore } from '../stores/graph';

const props = defineProps<{ activeRelPath: string | null }>();
const emit = defineEmits<{ openNote: [relPath: string]; createNote: [label: string] }>();
const graph = useGraphStore();
const { data, tooLarge, loading, error, mode, activeCenter, colorBy } = storeToRefs(graph);
const { filterFolders, filterTags, pathGlob, showOrphans, showDangling, showEmbeds } = storeToRefs(graph);
/** GraphCanvas defineExpose 的结构（vue-eslint 对 InstanceType<typeof SFC> 推出 any，显式收窄）。 */
interface GraphCanvasHandle {
  centerNode(query: string): boolean;
  fitGraph(): void;
}
const canvas = ref<GraphCanvasHandle | null>(null);
const searchQuery = ref('');
const searchMiss = ref(false);
const showForceConfirm = ref(false);
const filterHint = ref(false);
const legend = computed(() => (data.value ? buildLegend(data.value, colorBy.value) : []));

function openLocal(): void {
  if (props.activeRelPath) void graph.openLocal(props.activeRelPath);
}

function applyFilters(): void {
  filterHint.value = false;
  void graph.reload();
}

function clearFilters(): void {
  graph.clearFilters();
  void graph.reload();
}

function askForce(): void { showForceConfirm.value = true; }
function confirmForce(): void { showForceConfirm.value = false; void graph.forceRender(); }
function useFilterAction(): void { filterHint.value = true; void nextTick(() => { const el = document.querySelector<HTMLInputElement>('[data-testid="graph-filter-folders"]'); el?.focus(); }); }

function runSearch(): void {
  const found = canvas.value?.centerNode(searchQuery.value) ?? false;
  searchMiss.value = !found;
}

function onMode(next: 'global' | 'local'): void {
  if (next === 'local') openLocal();
  else void graph.openGlobal();
}

function onColorChange(event: Event): void {
  const v = (event.target as HTMLSelectElement).value;
  colorBy.value = v === 'tag' || v === 'orphan' ? v : 'folder';
}
</script>

<template>
  <section class="kp-graph" data-testid="graph-view" aria-label="知识图谱">
    <header class="kp-graph__head">
      <h2 class="kp-graph__title">知识图谱</h2>
      <button type="button" data-testid="graph-mode-global" :aria-pressed="mode === 'global'" @click="onMode('global')">全局</button>
      <button type="button" data-testid="graph-mode-local" :disabled="!props.activeRelPath" :aria-pressed="mode === 'local'" @click="onMode('local')">当前笔记</button>
      <span v-if="data" class="kp-graph__stats" data-testid="graph-stats">节点 {{ data.nodeCount }} · 边 {{ data.edgeCount }}</span>
      <span class="kp-graph__spacer" />
      <button type="button" data-testid="graph-refresh" :disabled="loading" @click="applyFilters()">刷新</button>
      <button type="button" data-testid="graph-close" @click="graph.close()">关闭</button>
    </header>

    <div class="kp-graph__controls" data-testid="graph-filters">
      <input v-model="filterFolders" data-testid="graph-filter-folders" placeholder="文件夹，逗号分隔" aria-label="按文件夹过滤">
      <input v-model="filterTags" data-testid="graph-filter-tags" placeholder="标签，逗号分隔" aria-label="按标签过滤">
      <input v-model="pathGlob" data-testid="graph-filter-glob" placeholder="路径通配符，如 **/*.md" aria-label="按路径通配符过滤">
      <label><input v-model="showOrphans" data-testid="graph-show-orphans" type="checkbox">显示孤立</label>
      <label><input v-model="showDangling" data-testid="graph-show-dangling" type="checkbox">显示悬空</label>
      <label><input v-model="showEmbeds" data-testid="graph-show-embeds" type="checkbox">显示嵌入边</label>
      <select :value="colorBy" data-testid="graph-color-by" aria-label="节点着色依据" @change="onColorChange">
        <option value="folder">按文件夹</option><option value="tag">按标签</option><option value="orphan">按孤立</option>
      </select>
      <button type="button" data-testid="graph-apply-filters" :disabled="loading" @click="applyFilters">应用过滤</button>
      <button type="button" data-testid="graph-clear-filters" @click="clearFilters">清空过滤</button>
    </div>
    <p v-if="filterHint" data-testid="graph-filter-hint" class="kp-graph__hint">请填写过滤条件后点击“应用过滤”。</p>

    <p v-if="loading" data-testid="graph-loading" class="kp-graph__state">正在加载图谱…</p>
    <div v-else-if="error" role="alert" data-testid="graph-error" class="kp-graph__state kp-graph__state--error">
      {{ error }} <button type="button" data-testid="graph-retry" @click="graph.reload()">重试</button>
    </div>
    <div v-else-if="tooLarge" data-testid="graph-too-large" role="alert" class="kp-graph__state">
      <p data-testid="graph-too-large-count">当前 {{ tooLarge.nodeCount }} 个节点，超过阈值 {{ tooLarge.threshold }}。请缩小范围后再渲染。</p>
      <div class="kp-graph__actions">
        <button type="button" data-testid="graph-use-local" :disabled="!props.activeRelPath" @click="openLocal()">使用局部图谱</button>
        <button type="button" data-testid="graph-use-filter" @click="useFilterAction()">应用过滤器</button>
        <button type="button" data-testid="graph-force" @click="askForce()">强制渲染</button>
      </div>
      <div v-if="showForceConfirm" data-testid="graph-force-confirm" role="alertdialog" class="kp-graph__confirm">
        <p>强制渲染大量节点可能造成卡顿与高内存占用，确定继续吗？</p>
        <button type="button" data-testid="graph-force-cancel" @click="showForceConfirm = false">取消</button>
        <button type="button" data-testid="graph-force-confirm-yes" @click="confirmForce()">确认强制渲染</button>
      </div>
    </div>
    <div v-else-if="data" class="kp-graph__body">
      <div class="kp-graph__search">
        <input v-model="searchQuery" data-testid="graph-node-search" placeholder="按名称定位节点" aria-label="图谱内搜索节点" @keyup.enter="runSearch()">
        <button type="button" data-testid="graph-node-search-go" @click="runSearch()">定位</button>
        <button type="button" data-testid="graph-fit" @click="canvas?.fitGraph()">适应窗口</button>
        <span v-if="searchMiss" data-testid="graph-search-miss">未找到匹配的节点</span>
      </div>
      <div class="kp-graph__main">
        <GraphCanvas ref="canvas" :data="data" :color-by="colorBy" @open-note="(p) => emit('openNote', p)" @create-note="(p) => emit('createNote', p)" />
        <aside class="kp-graph__legend" data-testid="graph-legend" aria-label="节点图例">
          <h3>图例</h3>
          <ul><li v-for="item in legend" :key="item.label"><span :style="{ background: item.color }" />{{ item.label }} ({{ item.count }})</li></ul>
          <p v-if="mode === 'local' && activeCenter">局部中心：{{ activeCenter }}</p>
        </aside>
      </div>
    </div>
    <p v-else class="kp-graph__state">暂无图谱数据</p>
  </section>
</template>

<style scoped>
.kp-graph { display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: 13px; background: var(--kp-bg); }
.kp-graph__head, .kp-graph__controls, .kp-graph__search { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: 1px solid var(--kp-border); }
.kp-graph__title { margin: 0; font-size: 15px; }
.kp-graph__spacer { flex: 1; } .kp-graph__stats { color: var(--kp-muted); }
.kp-graph__controls input:not([type='checkbox']), .kp-graph__search input { width: 150px; font-size: 12px; }
.kp-graph__body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.kp-graph__main { flex: 1; min-height: 0; display: flex; }
.kp-graph__legend { width: 150px; flex: 0 0 150px; overflow: auto; padding: 8px; border-left: 1px solid var(--kp-border); }
.kp-graph__legend h3 { margin: 0 0 6px; font-size: 12px; } .kp-graph__legend ul { margin: 0; padding: 0; list-style: none; }
.kp-graph__legend li { display: flex; align-items: center; gap: 5px; margin: 3px 0; }
.kp-graph__legend li span { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.kp-graph__state { padding: 16px; } .kp-graph__state--error { color: #b42318; } .kp-graph__hint { margin: 4px 10px; color: var(--kp-muted); }
.kp-graph__actions, .kp-graph__confirm { display: flex; flex-wrap: wrap; gap: 6px; } .kp-graph__confirm { margin-top: 8px; }
</style>
