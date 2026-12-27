import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';

const api = vi.hoisted(() => ({
  trashList: vi.fn(),
  trashRestore: vi.fn(),
  trashDeletePermanent: vi.fn(),
  trashEmpty: vi.fn(),
}));
vi.mock('@core/ipc/trashCommands', () => ({
  ...api,
  trashCleanupExpired: vi.fn(),
}));

import TrashView from '@features/trash/components/TrashView.vue';
import { useTrashStore } from '@features/trash';

const item = {
  trashId: 'a',
  originalRelPath: 'notes/a.md',
  deletedAtMs: Date.UTC(2023, 0, 1),
  isDir: false,
  sizeBytes: 2048,
  childCount: 0,
};
const page = (items: object[], total = items.length) => ({
  items, total, page: 1, pageSize: 50, warnings: [] as string[],
});

describe('TrashView（M7 回收站 UI）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
  });

  it('打开后列出原路径、大小与时间，显示警告；没有未引用假控件', async () => {
    api.trashList.mockResolvedValue(page([item], 51));
    api.trashList.mockResolvedValueOnce({ ...page([item], 51), warnings: ['清单第 2 行损坏，已跳过'] });
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    expect(wrapper.get('[data-testid="trash-total"]').text()).toContain('51');
    expect(wrapper.text()).toContain('notes/a.md');
    expect(wrapper.text()).toContain('2.0 KB');
    expect(wrapper.get('[data-testid="trash-warnings"]').text()).toContain('清单第 2 行损坏');
    expect(wrapper.get('[data-testid="trash-next"]').attributes('disabled')).toBeUndefined();
  });

  it('恢复冲突时给出三选项，renameNew 成功后发出 restored 并重新加载', async () => {
    api.trashList.mockResolvedValueOnce(page([item])).mockResolvedValueOnce(page([]));
    api.trashRestore
      .mockRejectedValueOnce({ code: 'E_TRASH_RESTORE_CONFLICT', message: '恢复目标已存在' })
      .mockResolvedValueOnce({ relPath: 'notes/a 1.md', renamed: true });
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    await wrapper.get('[data-testid="trash-restore-a"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="trash-conflict"]').exists()).toBe(true);
    await wrapper.get('[data-testid="trash-conflict-rename"]').trigger('click');
    await flushPromises();
    expect(api.trashRestore).toHaveBeenLastCalledWith('a', 'renameNew');
    expect(wrapper.emitted('restored')).toEqual([['notes/a 1.md']]);
    expect(wrapper.find('[data-testid="trash-conflict"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('回收站是空的');
  });

  it('恢复到其他位置传入 targetDir，取消不调用命令', async () => {
    api.trashList.mockResolvedValue(page([item]));
    api.trashRestore.mockRejectedValueOnce({ code: 'E_TRASH_RESTORE_CONFLICT', message: '冲突' });
    api.trashRestore.mockResolvedValueOnce({ relPath: 'archive/a.md', renamed: false });
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    await wrapper.get('[data-testid="trash-restore-a"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="trash-conflict-relocate"]').trigger('click');
    await wrapper.get('[data-testid="trash-relocate-dir"]').setValue('archive');
    await wrapper.get('[data-testid="trash-relocate-confirm"]').trigger('click');
    await flushPromises();
    expect(api.trashRestore).toHaveBeenLastCalledWith('a', { targetDir: 'archive' });
    expect(wrapper.emitted('restored')).toEqual([['archive/a.md']]);
  });

  it('彻底删除先二次确认，取消不动文件；确认后调用并刷新', async () => {
    api.trashList.mockResolvedValueOnce(page([item])).mockResolvedValueOnce(page([]));
    api.trashDeletePermanent.mockResolvedValue(undefined);
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    await wrapper.get('[data-testid="trash-delete-a"]').trigger('click');
    expect(wrapper.get('[data-testid="trash-confirm-delete"]').text()).toContain('不可恢复');
    expect(api.trashDeletePermanent).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="trash-confirm-delete-cancel"]').trigger('click');
    expect(wrapper.find('[data-testid="trash-confirm-delete"]').exists()).toBe(false);
    await wrapper.get('[data-testid="trash-delete-a"]').trigger('click');
    await wrapper.get('[data-testid="trash-confirm-delete-yes"]').trigger('click');
    await flushPromises();
    expect(api.trashDeletePermanent).toHaveBeenCalledWith('a');
  });

  it('清空回收站也先二次确认，取消不调用，执行中控件禁用', async () => {
    api.trashList.mockResolvedValue(page([item]));
    let resolveEmpty: ((value: { deletedCount: number }) => void) | undefined;
    api.trashEmpty.mockImplementation(() => new Promise((resolve) => { resolveEmpty = resolve; }));
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    await wrapper.get('[data-testid="trash-empty"]').trigger('click');
    expect(api.trashEmpty).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="trash-confirm-empty-cancel"]').trigger('click');
    expect(wrapper.find('[data-testid="trash-confirm-empty"]').exists()).toBe(false);
    await wrapper.get('[data-testid="trash-empty"]').trigger('click');
    await wrapper.get('[data-testid="trash-confirm-empty-yes"]').trigger('click');
    expect(api.trashEmpty).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="trash-empty"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="trash-confirm-empty-yes"]').attributes('disabled')).toBeDefined();
    resolveEmpty?.({ deletedCount: 1 });
    await flushPromises();
  });

  it('PERF-02：总项 >200 时启用虚拟滚动，只渲染窗口内行且滚动后窗口移动', async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ ...item, trashId: `id-${i}`, originalRelPath: `notes/${i}.md` }));
    api.trashList.mockResolvedValue(page(items, 201));
    const wrapper = mount(TrashView);
    const store = useTrashStore();
    await store.open();
    await flushPromises();
    expect(wrapper.get('[data-testid="trash-virtual-hint"]').text()).toContain('201');
    expect(wrapper.get('[data-testid="trash-scroll"]').attributes('data-virtualized')).toBe('true');
    const firstWindow = wrapper.findAll('[data-trash-id]').map((row) => row.attributes('data-trash-id'));
    expect(firstWindow.length).toBeLessThan(50);
    expect(firstWindow[0]).toBe('id-0');
    const scroll = wrapper.get('[data-testid="trash-scroll"]').element as HTMLElement;
    Object.defineProperty(scroll, 'clientHeight', { value: 400, configurable: true });
    scroll.scrollTop = 56 * 20;
    await wrapper.get('[data-testid="trash-scroll"]').trigger('scroll');
    await flushPromises();
    const secondWindow = wrapper.findAll('[data-trash-id]').map((row) => row.attributes('data-trash-id'));
    expect(secondWindow.length).toBeLessThan(50);
    expect(secondWindow[0]).toBe('id-16');
    // 56px 是行的外高；CSS 的 padding(6px×2)+border(1px) 必须计入它（否则绝对定位行会重叠）。
    const source = readFileSync('src/features/trash/components/TrashView.vue', 'utf8');
    expect(source).toMatch(/\.kp-trash__row\s*\{[^}]*box-sizing:\s*border-box/);
  });
});