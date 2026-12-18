//! 图谱纯逻辑（M6 批次 2；不依赖 DOM / cytoscape，可在单测直接断言）。

import type { GraphData, GraphNode } from '@core/ipc/graphCommands';

export type GraphColorBy = 'folder' | 'tag' | 'orphan';

export const DEFAULT_GRAPH_HOPS = 2;
export const MIN_GRAPH_HOPS = 1;
export const MAX_GRAPH_HOPS = 6;
export const DEFAULT_GRAPH_THRESHOLD = 3000;
export const MIN_GRAPH_THRESHOLD = 1;
export const MAX_GRAPH_THRESHOLD = 100_000;
export const GRAPH_PREF_KEYS = [
  'graph.hops', 'graph.nodeThreshold', 'graph.colorBy', 'graph.showOrphans', 'graph.showDangling',
] as const;

export function normalizeGraphHops(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : DEFAULT_GRAPH_HOPS;
  return Math.min(MAX_GRAPH_HOPS, Math.max(MIN_GRAPH_HOPS, n));
}

export function normalizeGraphThreshold(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : DEFAULT_GRAPH_THRESHOLD;
  return Math.min(MAX_GRAPH_THRESHOLD, Math.max(MIN_GRAPH_THRESHOLD, n));
}

export function normalizeColorBy(raw: unknown): GraphColorBy {
  if (raw === 'tag' || raw === '标签') return 'tag';
  if (raw === 'orphan' || raw === '孤立') return 'orphan';
  return 'folder';
}

export function booleanSetting(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

/** 过滤输入框：逗号/换行分隔；空项丢弃，标签去 #。 */
export function parseFilterList(text: string, stripHash = false): string[] {
  return text
    .split(/[\n,，]+/)
    .map((s) => {
      const t = s.trim();
      return stripHash ? t.replace(/^#/, '').trim() : t;
    })
    .filter((s) => s.length > 0);
}

export function nodeGroup(node: GraphNode, colorBy: GraphColorBy): string {
  if (colorBy === 'tag') return node.tags[0] ? `#${node.tags[0]}` : '无标签';
  if (colorBy === 'orphan') return node.orphan ? '孤立' : '非孤立';
  return node.folder.length > 0 ? node.folder : '根目录';
}

/** 稳定色相：同一组在任何刷新/重开后同色（只用于视觉分组，不是安全颜色）。 */
export function colorForGroup(group: string): string {
  let hash = 0;
  for (let i = 0; i < group.length; i += 1) hash = (hash * 31 + group.charCodeAt(i)) >>> 0;
  // Cytoscape 的 CSS 色解析要求逗号分隔的 hsl()；空格分隔会在每个节点上告警 3000 次并使构造变慢。
  return `hsl(${hash % 360}, 62%, 55%)`;
}

/** 度数→节点直径（单调、有上限；degree 0 也有可见大小）。 */
export function nodeSize(degree: number): number {
  return Math.min(54, Math.round(18 + Math.sqrt(Math.max(0, degree)) * 4));
}

export interface GraphElementData {
  [key: string]: unknown;
  id: string;
}

export interface GraphElementDefinition {
  data: GraphElementData;
  classes: string;
}

export function buildGraphElements(data: GraphData, colorBy: GraphColorBy): GraphElementDefinition[] {
  const nodes = data.nodes.map((n) => ({
    data: {
      id: n.id,
      label: n.label,
      kind: n.kind,
      relPath: n.relPath ?? '',
      degree: n.degree,
      size: nodeSize(n.degree),
      color: colorForGroup(nodeGroup(n, colorBy)),
    },
    classes: n.kind === 'ghost' ? 'kp-graph-node kp-graph-ghost' : 'kp-graph-node',
  }));
  const edges = data.edges.map((e) => ({
    data: { id: e.id, source: e.source, target: e.target, kind: e.kind, status: e.status },
    classes: `kp-graph-edge kp-graph-edge--${e.kind} kp-graph-edge--${e.status}`,
  }));
  return [...nodes, ...edges];
}

export interface LegendEntry {
  label: string;
  color: string;
  count: number;
}

export function buildLegend(data: GraphData, colorBy: GraphColorBy): LegendEntry[] {
  const counts = new Map<string, number>();
  for (const node of data.nodes) {
    if (node.kind === 'ghost') continue;
    const group = nodeGroup(node, colorBy);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .slice(0, 12)
    .map(([label, count]) => ({ label, color: colorForGroup(label), count }));
}
