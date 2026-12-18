import { flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { GraphData, GraphTooLarge } from '@core/ipc/graphCommands';
import type * as GraphCommandsModule from '@core/ipc/graphCommands';
import type * as CommandsModule from '@core/ipc/commands';

const hoisted = vi.hoisted(() => ({ full: vi.fn(), local: vi.fn(), pref: vi.fn() }));
vi.mock('@core/ipc/graphCommands', async (importOriginal) => {
  const actual = await importOriginal<typeof GraphCommandsModule>();
  return { ...actual, graphFull: hoisted.full, graphLocal: hoisted.local };
});
vi.mock('@core/ipc/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof CommandsModule>();
  return { ...actual, preferenceGet: hoisted.pref };
});

import { useGraphStore } from '@features/graph/stores/graph';

const data: GraphData = {
  tooLarge: false,
  nodeCount: 1,
  edgeCount: 0,
  nodes: [{ id: 'note:1', kind: 'note', label: 'a.md', relPath: 'a.md', degree: 0, folder: '', tags: [], orphan: true }],
  edges: [],
};
const two: GraphData = { ...data, nodeCount: 2, nodes: [...data.nodes, { id: 'note:2', kind: 'note', label: 'b.md', relPath: 'b.md', degree: 1, folder: '', tags: [], orphan: false }] };
const too: GraphTooLarge = { tooLarge: true, nodeCount: 5000, threshold: 3000 };

describe('graph store（M6-2/3）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.full.mockReset(); hoisted.local.mockReset(); hoisted.pref.mockReset();
    hoisted.pref.mockResolvedValue({ values: {} });
  });

  it('openGlobal：读取设置 → graphFull(filters, threshold) 填 data，不误设 tooLarge', async () => {
    hoisted.full.mockResolvedValue(data);
    const s = useGraphStore();
    await s.openGlobal();
    expect(s.visible).toBe(true); expect(s.mode).toBe('global'); expect(s.data).toEqual(data);
    expect(hoisted.full).toHaveBeenCalledWith({
      folders: [], tags: [], showOrphans: true, showDangling: false, showEmbeds: true,
    }, 3000);
  });

  it('settings/过滤器映射：hops/阈值/着色/开关均合法，pathGlob 只在非空时传', async () => {
    hoisted.pref.mockResolvedValue({ values: {
      'graph.hops': 99, 'graph.nodeThreshold': 2, 'graph.colorBy': '标签', 'graph.showOrphans': false, 'graph.showDangling': true,
    } });
    hoisted.full.mockResolvedValue(data);
    const s = useGraphStore();
    s.filterFolders = 'work, personal'; s.filterTags = '#项目，个人'; s.pathGlob = 'work/*.md'; s.showEmbeds = false;
    await s.openGlobal();
    expect(s.hops).toBe(6); expect(s.threshold).toBe(2); expect(s.colorBy).toBe('tag'); expect(s.showOrphans).toBe(false);
    expect(hoisted.full).toHaveBeenCalledWith({
      folders: ['work', 'personal'], tags: ['项目', '个人'], showOrphans: false, showDangling: true, showEmbeds: false, pathGlob: 'work/*.md',
    }, 2);
  });

  it('TooLarge：data=null、保留计数/阈值；确认后 forceRender 用当前 nodeCount 放宽 limit 并恢复 data', async () => {
    hoisted.full.mockResolvedValueOnce(too).mockResolvedValueOnce(data);
    const s = useGraphStore();
    await s.openGlobal();
    expect(s.tooLarge).toEqual(too); expect(s.data).toBeNull();
    await s.forceRender();
    expect(hoisted.full).toHaveBeenLastCalledWith(expect.any(Object), 5000);
    expect(s.tooLarge).toBeNull(); expect(s.data).toEqual(data);
  });

  it('openLocal：把当前笔记作为中心，hops 来自设置并带同样 filters；local 结果不产生 TooLarge', async () => {
    hoisted.pref.mockResolvedValue({ values: { 'graph.hops': 3 } });
    hoisted.local.mockResolvedValue(data);
    const s = useGraphStore();
    await s.openLocal('a.md');
    expect(s.visible).toBe(true); expect(s.mode).toBe('local'); expect(s.activeCenter).toBe('a.md');
    expect(hoisted.local).toHaveBeenCalledWith('a.md', 3, expect.any(Object));
    expect(s.tooLarge).toBeNull(); expect(s.data).toEqual(data);
    s.showDangling = true; hoisted.local.mockResolvedValue(two); s.mode = 'local'; s.activeCenter = 'a.md';
    await s.reload(); await flushPromises();
    expect(hoisted.local).toHaveBeenLastCalledWith('a.md', 3, expect.objectContaining({ showDangling: true }));
  });

  it('错误可见且不留旧数据：graphFull 失败 → error，data/tooLarge 置空；loading 复位', async () => {
    hoisted.full.mockRejectedValue(new Error('索引库损坏'));
    const s = useGraphStore();
    await s.openGlobal();
    expect(s.loading).toBe(false); expect(s.error).toContain('索引库损坏'); expect(s.data).toBeNull(); expect(s.tooLarge).toBeNull();
  });

  it('竞态：前一次慢响应晚到不得覆盖后一次（序号守卫），并正确结束 loading', async () => {
    let resolveFirst: ((v: GraphData) => void) | undefined;
    const firstPromise = new Promise<GraphData>((r) => { resolveFirst = r; });
    hoisted.full.mockReturnValueOnce(firstPromise).mockResolvedValueOnce(two);
    const s = useGraphStore();
    const first = s.openGlobal();
    await flushPromises();
    const second = s.openGlobal();
    await second;
    expect(s.data).toEqual(two);
    resolveFirst?.(data);
    await first; await flushPromises();
    expect(s.data).toEqual(two); expect(s.loading).toBe(false);
  });

  it('close：清空视图/数据/错误并作废在途响应', async () => {
    hoisted.full.mockResolvedValue(data);
    const s = useGraphStore();
    await s.openGlobal();
    s.close();
    expect(s.visible).toBe(false); expect(s.data).toBeNull(); expect(s.tooLarge).toBeNull(); expect(s.error).toBeNull(); expect(s.loading).toBe(false);
  });
});
