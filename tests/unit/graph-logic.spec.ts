import { describe, expect, it } from 'vitest';
import type { GraphData, GraphNode } from '@core/ipc/graphCommands';
import {
  booleanSetting, buildGraphElements, buildLegend, colorForGroup, nodeGroup, nodeSize,
  normalizeColorBy, normalizeGraphHops, normalizeGraphThreshold, parseFilterList,
} from '@features/graph/logic';

function node(over: Partial<GraphNode> = {}): GraphNode {
  return {
    id: 'note:1', kind: 'note', label: 'A.md', relPath: 'A.md', degree: 1,
    folder: '', tags: [], orphan: false, ...over,
  };
}

const sample: GraphData = {
  tooLarge: false,
  nodeCount: 3,
  edgeCount: 1,
  nodes: [
    node({ id: 'note:1', label: 'A.md', folder: 'work', tags: ['项目'], degree: 9 }),
    node({ id: 'note:2', label: 'B.md', folder: '', tags: [], degree: 0, orphan: true }),
    { id: 'ghost:missing', kind: 'ghost', label: 'missing', degree: 0, folder: '', tags: [], orphan: false },
  ],
  edges: [{ id: 'link:1', source: 'note:1', target: 'note:2', kind: 'link', status: 'resolved' }],
};

describe('图谱设置的纯函数（M6-Q5/Q6）', () => {
  it('hops/threshold 夹取到 PRD 范围；colorBy 接受值/中文/未知', () => {
    expect(normalizeGraphHops(undefined)).toBe(2);
    expect(normalizeGraphHops(0)).toBe(1);
    expect(normalizeGraphHops(99)).toBe(6);
    expect(normalizeGraphThreshold('x')).toBe(3000);
    expect(normalizeGraphThreshold(0)).toBe(1);
    expect(normalizeGraphThreshold(999_999)).toBe(100_000);
    expect(normalizeColorBy('tag')).toBe('tag');
    expect(normalizeColorBy('标签')).toBe('tag');
    expect(normalizeColorBy('orphan')).toBe('orphan');
    expect(normalizeColorBy('weird')).toBe('folder');
    expect(booleanSetting(undefined, true)).toBe(true);
    expect(booleanSetting(false, true)).toBe(false);
  });
  it('filter list：逗号/全角逗号/换行均可，标签去 # 且丢空项', () => {
    expect(parseFilterList(' work, 项目\n个人， ')).toEqual(['work', '项目', '个人']);
    expect(parseFilterList('#工作, #项目')).toEqual(['#工作', '#项目']);
    expect(parseFilterList('#工作, #项目', true)).toEqual(['工作', '项目']);
  });
});

describe('图谱元素/图例（M6-2）', () => {
  it('buildGraphElements 产出节点与边，给 node 附 degree 大小与稳定色；边保留 kind/status class', () => {
    const el = buildGraphElements(sample, 'folder');
    expect(el).toHaveLength(4);
    const a = el.find((x) => x.data.id === 'note:1')!;
    expect(a.data.size).toBe(nodeSize(9));
    expect(a.data.color).toBe(colorForGroup('work'));
    expect(a.classes).toBe('kp-graph-node');
    expect(el.find((x) => x.data.id === 'ghost:missing')!.classes).toContain('kp-graph-ghost');
    expect(el.find((x) => x.data.id === 'link:1')!.classes).toContain('kp-graph-edge--link');
    expect(el.find((x) => x.data.id === 'link:1')!.classes).toContain('kp-graph-edge--resolved');
  });
  it('nodeGroup：folder 根=根目录；tag 无标签分组；orphan 二分组', () => {
    expect(nodeGroup(sample.nodes[0]!, 'folder')).toBe('work');
    expect(nodeGroup(sample.nodes[1]!, 'folder')).toBe('根目录');
    expect(nodeGroup(sample.nodes[0]!, 'tag')).toBe('#项目');
    expect(nodeGroup(sample.nodes[1]!, 'tag')).toBe('无标签');
    expect(nodeGroup(sample.nodes[1]!, 'orphan')).toBe('孤立');
    expect(nodeGroup(sample.nodes[0]!, 'orphan')).toBe('非孤立');
  });
  it('节点大小随 degree 单调、有上限；同组颜色稳定，不同组不全同', () => {
    expect(nodeSize(0)).toBe(18);
    expect(nodeSize(9)).toBeGreaterThan(nodeSize(4));
    expect(nodeSize(10_000)).toBe(54);
    expect(colorForGroup('work')).toBe(colorForGroup('work'));
    expect(colorForGroup('work')).toMatch(/^hsl\(\d+, 62%, 55%\)$/);
    expect(new Set(['work', '个人', '根目录'].map(colorForGroup)).size).toBeGreaterThan(1);
  });
  it('buildLegend 跳过 ghost、按数量降序、最多 12 项', () => {
    const legend = buildLegend(sample, 'folder');
    expect(legend.map((x) => x.label)).toEqual(['根目录', 'work']);
    expect(legend.find((x) => x.label === 'work')!.count).toBe(1);
    expect(legend.some((x) => x.label.includes('missing'))).toBe(false);
  });
});
