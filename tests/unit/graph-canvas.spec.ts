import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphData } from '@core/ipc/graphCommands';

const hoisted = vi.hoisted(() => {
  const calls: string[] = [];
  type Chain = { addClass: (name: string) => Chain; removeClass: (name: string) => Chain };
  const chain = (tag: string): Chain => {
    const c: Chain = {
      addClass: (name) => { calls.push(`${tag}.addClass:${name}`); return c; },
      removeClass: (name) => { calls.push(`${tag}.removeClass:${name}`); return c; },
    };
    return c;
  };
  const listeners: Record<string, (event: { target: unknown }) => void> = {};
  const cy = {
    on: vi.fn((name: string, _selector: string, handler: (event: { target: unknown }) => void) => { listeners[name] = handler; }),
    one: vi.fn(),
    removeListener: vi.fn((name: string) => { delete listeners[name]; }),
    batch: vi.fn((fn: () => void) => fn()),
    elements: vi.fn(() => chain('elements')),
    nodes: vi.fn(() => chain('nodes')),
    layout: vi.fn(() => ({ run: vi.fn() })),
    add: vi.fn(), center: vi.fn(), zoom: vi.fn(() => 1), destroy: vi.fn(),
  };
  const cytoscape = Object.assign(vi.fn(() => cy), { use: vi.fn() });
  return { calls, chain, listeners, cy, cytoscape };
});
vi.mock('cytoscape', () => ({ default: hoisted.cytoscape }));
vi.mock('cytoscape-fcose', () => ({ default: {} }));

import GraphCanvas from '@features/graph/components/GraphCanvas.vue';
import { buildGraphElements, nodeSize } from '@features/graph/logic';

const DATA: GraphData = {
  tooLarge: false, nodeCount: 2, edgeCount: 1,
  nodes: [
    { id: 'note:1', kind: 'note', label: 'A', relPath: 'A.md', degree: 1, folder: '', tags: [], orphan: false },
    { id: 'note:2', kind: 'note', label: 'B', relPath: 'B.md', degree: 1, folder: '', tags: [], orphan: false },
  ],
  edges: [{ id: 'e1', source: 'note:1', target: 'note:2', kind: 'link', status: 'resolved' }],
};

function bigGraph(): GraphData {
  const nodes = Array.from({ length: 500 }, (_, i) => ({
    id: `note:${i}`, kind: 'note' as const, label: `N${i}.md`, relPath: `N${i}.md`,
    degree: 2, folder: '', tags: [], orphan: false,
  }));
  const degree = new Map<number, number>();
  const edges: GraphData['edges'] = [];
  const add = (i: number, j: number): void => {
    edges.push({ id: `e${edges.length}`, source: `note:${i}`, target: `note:${j}`, kind: 'link', status: 'resolved' });
    degree.set(i, (degree.get(i) ?? 0) + 1); degree.set(j, (degree.get(j) ?? 0) + 1);
  };
  for (let i = 0; i < 500; i += 1) { add(i, (i + 1) % 500); add(i, (i + 2) % 500); }
  for (let i = 0; i < 200; i += 1) add(i, (i + 3) % 500);
  nodes.forEach((n, i) => { n.degree = degree.get(i) ?? 0; });
  return { tooLarge: false, nodeCount: 500, edgeCount: 1200, nodes, edges };
}

describe('GraphCanvas（AC-GRAPH-02/04 的 cytoscape 生命周期与事件接线）', () => {
  beforeEach(() => { hoisted.calls.length = 0; for (const k of Object.keys(hoisted.listeners)) delete hoisted.listeners[k]; vi.clearAllMocks(); });
  it('hover 高亮节点+closest 邻居、其余暗化；移出恢复；点击 note 打开、ghost 创建', () => {
    const w = mount(GraphCanvas, { props: { data: DATA, colorBy: 'folder' } });
    expect(hoisted.cy.one).toHaveBeenCalledWith('layoutstop', expect.any(Function));
    const node = {
      isNode: () => true, data: () => ({ kind: 'note', relPath: 'A.md', label: 'A' }),
      closedNeighborhood: () => hoisted.chain('neighborhood'),
    };
    hoisted.listeners.mouseover!({ target: node });
    expect(hoisted.calls).toContain('elements.addClass:kp-graph-dimmed');
    expect(hoisted.calls).toContain('neighborhood.removeClass:kp-graph-dimmed');
    expect(hoisted.calls).toContain('neighborhood.addClass:kp-graph-highlighted');
    hoisted.listeners.mouseout!({ target: node });
    expect(hoisted.calls).toContain('elements.removeClass:kp-graph-highlighted');
    hoisted.listeners.tap!({ target: node });
    expect(w.emitted('openNote')?.[0]).toEqual(['A.md']);
    const ghost = { isNode: () => true, data: () => ({ kind: 'ghost', label: 'missing' }) };
    hoisted.listeners.tap!({ target: ghost });
    expect(w.emitted('createNote')?.[0]).toEqual(['missing']);
    w.unmount();
  });
  it('AC-GRAPH-01：500 节点/1200 边的确定性快照映射为同量元素，抽查 10 个节点度数与数据一致', () => {
    const big = bigGraph();
    const elements = buildGraphElements(big, 'folder');
    const nodes = elements.filter((e) => e.classes.includes('kp-graph-node'));
    const edges = elements.filter((e) => e.classes.includes('kp-graph-edge'));
    expect(nodes).toHaveLength(500); expect(edges).toHaveLength(1200);
    for (const i of [0, 19, 37, 88, 149, 200, 251, 317, 412, 499]) {
      expect(nodes[i]!.data.degree).toBe(big.nodes[i]!.degree);
      expect(nodes[i]!.data.size).toBe(nodeSize(big.nodes[i]!.degree));
    }
    const w = mount(GraphCanvas, { props: { data: big, colorBy: 'folder' } });
    expect(hoisted.cytoscape).toHaveBeenCalledTimes(1);
    w.unmount();
  });
  it('卸载时 removeListener(mouseover/mouseout/tap) 并 destroy，不留回调', () => {
    const w = mount(GraphCanvas, { props: { data: DATA, colorBy: 'folder' } });
    expect(hoisted.cytoscape).toHaveBeenCalledTimes(1);
    w.unmount();
    expect(hoisted.cy.removeListener).toHaveBeenCalledWith('mouseover');
    expect(hoisted.cy.removeListener).toHaveBeenCalledWith('mouseout');
    expect(hoisted.cy.removeListener).toHaveBeenCalledWith('tap');
    expect(hoisted.cy.destroy).toHaveBeenCalledTimes(1);
    expect(Object.keys(hoisted.listeners)).toEqual([]);
  });
  it('卸载时取消尚未触发的 layoutstop rAF，不留动画帧回调（AC-GRAPH-04）', () => {
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(42);
    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const w = mount(GraphCanvas, { props: { data: DATA, colorBy: 'folder' } });
    const handler = hoisted.cy.one.mock.calls.find((c) => c[0] === 'layoutstop')?.[1] as (() => void) | undefined;
    handler?.();
    expect(raf).toHaveBeenCalledTimes(1);
    w.unmount();
    expect(cancel).toHaveBeenCalledWith(42);
    raf.mockRestore(); cancel.mockRestore();
  });
  it('FR-GRAPH-08：centerNode 大小写不敏感过滤 label、选中命中节点并 center/zoom；无命中返回 false', () => {
    const node = { addClass: vi.fn(), data: (k: string) => (k === 'label' ? 'Alpha Node' : undefined) };
    const nodesMock = hoisted.cy.nodes as unknown as { mockReturnValueOnce: (value: unknown) => typeof nodesMock };
    nodesMock.mockReturnValueOnce({ filter: (pred: (n: typeof node) => boolean) => (pred(node) ? [node] : []) }).mockReturnValueOnce({ removeClass: vi.fn() });
    const w = mount(GraphCanvas, { props: { data: DATA, colorBy: 'folder' } });
    const api = w.vm as unknown as { centerNode: (q: string) => boolean };
    expect(api.centerNode(' alpha ')).toBe(true);
    expect(node.addClass).toHaveBeenCalledWith('kp-graph-selected');
    expect(hoisted.cy.center).toHaveBeenCalledWith(node);
    expect(hoisted.cy.zoom).toHaveBeenCalled();
    nodesMock.mockReturnValueOnce({ filter: () => [] });
    expect(api.centerNode('missing')).toBe(false);
    w.unmount();
  });
});
