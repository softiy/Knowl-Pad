import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { GraphData, GraphTooLarge } from '@core/ipc/graphCommands';

const canvasMock = vi.hoisted(() => ({ centerNode: vi.fn(() => true), fitGraph: vi.fn() }));

vi.mock('@features/graph/components/GraphCanvas.vue', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'GraphCanvasStub',
      props: { data: { type: Object, required: true }, colorBy: { type: String, required: true } },
      emits: ['openNote', 'createNote'],
      setup(_, { expose }) { expose({ centerNode: canvasMock.centerNode, fitGraph: canvasMock.fitGraph }); return () => h('div', { 'data-testid': 'graph-canvas-stub' }); },
    }),
  };
});

import GraphView from '@features/graph/components/GraphView.vue';
import { useGraphStore } from '@features/graph/stores/graph';

const data: GraphData = {
  tooLarge: false, nodeCount: 2, edgeCount: 1,
  nodes: [
    { id: 'note:1', kind: 'note', label: 'A.md', relPath: 'A.md', degree: 1, folder: 'work', tags: [], orphan: false },
    { id: 'note:2', kind: 'note', label: 'B.md', relPath: 'B.md', degree: 1, folder: 'work', tags: [], orphan: false },
  ],
  edges: [{ id: 'link:1', source: 'note:1', target: 'note:2', kind: 'link', status: 'resolved' }],
};
const too: GraphTooLarge = { tooLarge: true, nodeCount: 20_000, threshold: 3000 };

function showGlobal() {
  const s = useGraphStore(); s.visible = true; s.mode = 'global'; s.data = data; s.loading = false; s.error = null; s.tooLarge = null; return s;
}

describe('GraphView（M6-2/3 UI 接线）', () => {
  beforeEach(() => { setActivePinia(createPinia()); canvasMock.centerNode.mockClear(); });

  it('数据态显示节点/边计数、画布、图例，并向父层转发节点点击/幽灵创建事件', async () => {
    showGlobal();
    const w = mount(GraphView, { props: { activeRelPath: 'a.md' } });
    expect(w.get('[data-testid="graph-stats"]').text()).toContain('节点 2');
    expect(w.find('[data-testid="graph-legend"]').text()).toContain('work');
    const canvas = w.findComponent({ name: 'GraphCanvasStub' });
    canvas.vm.$emit('openNote', 'A.md'); canvas.vm.$emit('createNote', 'missing');
    expect(w.emitted('openNote')?.[0]).toEqual(['A.md']);
    expect(w.emitted('createNote')?.[0]).toEqual(['missing']);
    w.unmount();
  });

  it('FR-GRAPH-08：图谱内名称搜索调用 canvas.centerNode（含未命中提示），不误调全文搜索', async () => {
    showGlobal();
    const w = mount(GraphView, { props: { activeRelPath: null } });
    await w.get('[data-testid="graph-node-search"]').setValue('B.md');
    await w.get('[data-testid="graph-node-search-go"]').trigger('click');
    expect(canvasMock.centerNode).toHaveBeenCalledWith('B.md');
    canvasMock.centerNode.mockReturnValueOnce(false);
    await w.get('[data-testid="graph-node-search-go"]').trigger('click');
    expect(w.find('[data-testid="graph-search-miss"]').exists()).toBe(true);
    expect(w.emitted('openNote')).toBeUndefined();
    w.unmount();
  });

  it('AC-GRAPH-03 降级态：显示节点数+阈值+三操作；强制渲染必须二次确认；无当前笔记时局部图谱禁用', async () => {
    const s = useGraphStore(); s.visible = true; s.tooLarge = too; s.data = null;
    const force = vi.spyOn(s, 'forceRender').mockResolvedValue();
    const w = mount(GraphView, { props: { activeRelPath: null } });
    const box = w.get('[data-testid="graph-too-large"]').text();
    expect(box).toContain('20000'); expect(box).toContain('3000');
    expect(w.get('[data-testid="graph-use-local"]').attributes('disabled')).toBeDefined();
    expect(w.find('[data-testid="graph-force-confirm"]').exists()).toBe(false);
    await w.get('[data-testid="graph-force"]').trigger('click');
    expect(w.find('[data-testid="graph-force-confirm"]').exists()).toBe(true);
    await w.get('[data-testid="graph-force-cancel"]').trigger('click');
    expect(force).not.toHaveBeenCalled();
    await w.get('[data-testid="graph-force"]').trigger('click');
    await w.get('[data-testid="graph-force-confirm-yes"]').trigger('click');
    expect(force).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it('「应用过滤」「清空过滤」调 store.reload；空过滤+showDangling 是用户可改的本地过滤值', async () => {
    const s = showGlobal();
    const reload = vi.spyOn(s, 'reload').mockResolvedValue();
    const w = mount(GraphView, { props: { activeRelPath: null } });
    const dangling = w.get('[data-testid="graph-show-dangling"]');
    await dangling.setValue(true);
    expect(s.showDangling).toBe(true);
    await w.get('[data-testid="graph-apply-filters"]').trigger('click');
    expect(reload).toHaveBeenCalled();
    await w.get('[data-testid="graph-clear-filters"]').trigger('click');
    expect(s.showDangling).toBe(false);
    w.unmount();
  });

  it('失败态有可见错误与重试；loading 时不显示旧 tooLarge', async () => {
    const s = useGraphStore(); s.visible = true; s.error = '索引库损坏'; s.tooLarge = too; s.data = data;
    const reload = vi.spyOn(s, 'reload').mockResolvedValue();
    const w = mount(GraphView, { props: { activeRelPath: null } });
    expect(w.get('[data-testid="graph-error"]').text()).toContain('索引库损坏');
    await w.get('[data-testid="graph-retry"]').trigger('click');
    expect(reload).toHaveBeenCalled();
    s.error = null; s.loading = true; await flushPromises();
    expect(w.find('[data-testid="graph-loading"]').exists()).toBe(true);
    expect(w.find('[data-testid="graph-too-large"]').exists()).toBe(false);
    w.unmount();
  });
});
