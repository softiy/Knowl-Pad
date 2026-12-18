<script setup lang="ts">
// 图谱画布（M6 批次 2/3）：唯一接触 cytoscape 的组件；纯数据转换/配色在 ../logic。
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import type { Core, ElementDefinition, EventObject, LayoutOptions, NodeSingular, StylesheetJson } from 'cytoscape';
import type { GraphData } from '@core/ipc/graphCommands';
import { buildGraphElements, type GraphColorBy } from '../logic';

cytoscape.use(fcose);

const props = defineProps<{ data: GraphData; colorBy: GraphColorBy }>();
const emit = defineEmits<{ openNote: [relPath: string]; createNote: [label: string] }>();
const container = ref<HTMLDivElement | null>(null);
let cy: Core | null = null;

const LAYOUT = {
  name: 'fcose', animate: false, fit: true, padding: 30, randomize: true, quality: 'draft',
  nodeRepulsion: 5500, idealEdgeLength: 90,
} as unknown as LayoutOptions;

const DENSE_LAYOUT = { ...LAYOUT, numIter: 500 } as unknown as LayoutOptions;

const STYLES = [
  { selector: 'node', style: {
    width: 'data(size)', height: 'data(size)', 'background-color': 'data(color)',
    label: 'data(label)', 'font-size': 11, color: '#59636e', 'text-valign': 'bottom',
    'text-margin-y': 4, 'text-wrap': 'wrap', 'text-max-width': '140px',
    'border-width': 2, 'border-color': '#ffffff',
  } },
  { selector: '.kp-graph-ghost', style: {
    'background-color': '#9ca3af', 'border-style': 'dashed', 'border-color': '#4b5563',
    opacity: 0.6, 'text-opacity': 0.8,
  } },
  { selector: 'edge', style: {
    width: 1.4, 'line-color': '#9aa7b4', 'target-arrow-shape': 'triangle',
    'target-arrow-color': '#9aa7b4', 'curve-style': 'bezier', opacity: 0.85,
  } },
  { selector: '.kp-graph-edge--embed', style: { 'line-style': 'dashed', 'line-color': '#6b9b83', 'target-arrow-color': '#6b9b83' } },
  { selector: '.kp-graph-edge--dangling', style: { 'line-style': 'dotted', opacity: 0.55 } },
  { selector: '.kp-graph-dimmed', style: { opacity: 0.12 } },
  { selector: '.kp-graph-highlighted', style: { 'border-width': 4, 'border-color': '#e8a317', opacity: 1 } },
  { selector: '.kp-graph-selected', style: { 'border-width': 5, 'border-color': '#d9480f' } },
] as unknown as StylesheetJson;
/** 大图关闭文字标签（标签测量是 Cytoscape 构造/布局的显著成本）；颜色、大小与交互不变，名称搜索仍走 data.label。 */
const DENSE_STYLES = [
  { selector: 'node', style: { ...(STYLES[0] as unknown as { style: Record<string, unknown> }).style, label: '' } },
  STYLES[1],
  { selector: 'edge', style: { ...(STYLES[2] as unknown as { style: Record<string, unknown> }).style, 'curve-style': 'straight', 'target-arrow-shape': 'none' } },
  ...STYLES.slice(3),
] as unknown as StylesheetJson;

function nodeFromEvent(event: EventObject): NodeSingular | null {
  // EventObject.target 在 cytoscape 类型里是 any；按 node 事件的实际运行时形状收窄。
  const target = event.target as NodeSingular;
  return target.isNode() ? target : null;
}

function onOver(event: EventObject): void {
  const node = nodeFromEvent(event);
  if (cy === null || node === null) return;
  cy.batch(() => {
    cy?.elements().addClass('kp-graph-dimmed');
    node.closedNeighborhood().removeClass('kp-graph-dimmed').addClass('kp-graph-highlighted');
  });
}

function onOut(): void {
  if (cy === null) return;
  cy.batch(() => {
    cy?.elements().removeClass('kp-graph-dimmed').removeClass('kp-graph-highlighted');
    cy?.nodes('.kp-graph-selected').addClass('kp-graph-selected');
  });
}

function onClick(event: EventObject): void {
  const node = nodeFromEvent(event);
  if (node === null) return;
  const data = node.data() as { kind?: unknown; relPath?: unknown; label?: unknown };
  if (data.kind === 'ghost') emit('createNote', typeof data.label === 'string' ? data.label : '');
  else if (typeof data.relPath === 'string' && data.relPath.length > 0) emit('openNote', data.relPath);
}

let stopMarkRaf: number | null = null;

function runLayout(): void {
  if (cy === null) return;
  if (stopMarkRaf !== null) { cancelAnimationFrame(stopMarkRaf); stopMarkRaf = null; }
  // NFR-PERF-12 的终点钩子：layoutstop → 下一帧（可见渲染）打一个 performance.mark，供 CDP 采样读取。
  cy.one('layoutstop', () => {
    stopMarkRaf = requestAnimationFrame(() => { stopMarkRaf = null; performance.mark('kp-graph:layoutstop'); });
  });
  performance.mark('kp-graph:layout-start');
  cy.layout(props.data.nodeCount > 1500 ? DENSE_LAYOUT : LAYOUT).run();
  performance.mark('kp-graph:layout-return');
}

function mountGraph(): void {
  if (container.value === null) return;
  performance.mark('kp-graph:mount-start');
  cy = cytoscape({
    container: container.value,
    elements: buildGraphElements(props.data, props.colorBy) as unknown as ElementDefinition[],
    style: props.data.nodeCount > 1500 ? DENSE_STYLES : STYLES, layout: { name: 'preset' }, minZoom: 0.1, maxZoom: 3,
  });
  performance.mark('kp-graph:cy-created');
  cy.on('mouseover', 'node', onOver);
  cy.on('mouseout', 'node', onOut);
  cy.on('tap', 'node', onClick);
  runLayout();
}

function rebuildData(): void {
  if (cy === null) return;
  cy.elements().remove();
  cy.add(buildGraphElements(props.data, props.colorBy));
  runLayout();
}

function centerNode(query: string): boolean {
  if (cy === null) return false;
  const q = query.trim().toLowerCase();
  if (q.length === 0) return false;
  const hits = cy.nodes().filter((n) => String(n.data('label') ?? '').toLowerCase().includes(q));
  if (hits.length === 0) return false;
  cy.nodes().removeClass('kp-graph-selected');
  const hit = hits[0];
  hit.addClass('kp-graph-selected');
  cy.center(hit);
  cy.zoom(Math.max(cy.zoom(), 1.15));
  return true;
}

function fitGraph(): void {
  cy?.fit(undefined, 30);
}

onMounted(mountGraph);
watch(() => props.data, rebuildData);
watch(() => props.colorBy, rebuildData);
onBeforeUnmount(() => {
  if (stopMarkRaf !== null) { cancelAnimationFrame(stopMarkRaf); stopMarkRaf = null; }
  cy?.removeListener('mouseover'); cy?.removeListener('mouseout'); cy?.removeListener('tap');
  cy?.destroy();
  cy = null;
});

defineExpose({ centerNode, fitGraph });
</script>

<template>
  <div ref="container" class="kp-graph-canvas" data-testid="graph-canvas" role="img" aria-label="知识图谱画布" />
</template>

<style scoped>
.kp-graph-canvas { width: 100%; height: 100%; min-height: 360px; background: var(--kp-bg); }
</style>
