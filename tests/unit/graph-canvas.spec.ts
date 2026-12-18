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

const DATA: GraphData = {
  tooLarge: false, nodeCount: 2, edgeCount: 1,
  nodes: [
    { id: 'note:1', kind: 'note', label: 'A', relPath: 'A.md', degree: 1, folder: '', tags: [], orphan: false },
    { id: 'note:2', kind: 'note', label: 'B', relPath: 'B.md', degree: 1, folder: '', tags: [], orphan: false },
  ],
  edges: [{ id: 'e1', source: 'note:1', target: 'note:2', kind: 'link', status: 'resolved' }],
};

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
});
