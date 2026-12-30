import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type * as CommandsModule from '@core/ipc/commands';

const h = vi.hoisted(() => ({ list: vi.fn(), del: vi.fn() }));
vi.mock('@core/ipc/attachCommands', () => ({ attachmentUnreferencedList: h.list }));
vi.mock('@core/ipc/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof CommandsModule>();
  return { ...actual, fileDelete: h.del };
});

import UnreferencedAttachments from '@features/attachments/components/UnreferencedAttachments.vue';
import { useFileTreeStore } from '@features/file-tree/stores/fileTree';

const rows = [
  { relPath: 'assets/unused.png', name: 'unused.png', ext: 'png', kind: 'attachment', sizeBytes: 2, mtimeMs: 1 },
  { relPath: 'misc.xyz', name: 'misc.xyz', ext: 'xyz', kind: 'other', sizeBytes: 3, mtimeMs: 1 },
];

describe('未引用附件（FR-ATTACH-09）', () => {
  beforeEach(() => { setActivePinia(createPinia()); h.list.mockReset(); h.del.mockReset(); window.confirm = vi.fn(() => true); });
  it('打开列出清单；默认全选；取消确认不删除；确认后逐个软删除并刷新列表', async () => {
    h.list.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    h.del.mockResolvedValue({ relPath: 'x', trashedCount: 1 });
    const tree = useFileTreeStore(); const removed = vi.spyOn(tree, 'pathRemoved');
    const w = mount(UnreferencedAttachments);
    await w.get('[data-testid="unreferenced-attachments"]').trigger('click');
    await flushPromises();
    expect(h.list).toHaveBeenCalledTimes(1);
    expect(w.get('[data-testid="unreferenced-dialog"]').text()).toContain('assets/unused.png');
    expect(w.get('[data-testid="unreferenced-boundary"]').text()).toContain('引用式链接');
    expect(w.get('[data-testid="unreferenced-boundary"]').text()).toContain('暂不识别');
    expect(w.get('[data-testid="unreferenced-delete"]').text()).toContain('2');
    (window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    await w.get('[data-testid="unreferenced-delete"]').trigger('click');
    expect(h.del).not.toHaveBeenCalled();
    await w.get('[data-testid="unreferenced-delete"]').trigger('click');
    await flushPromises();
    expect(h.del).toHaveBeenCalledTimes(2); expect(h.del).toHaveBeenCalledWith('assets/unused.png');
    expect(removed).toHaveBeenCalledWith('assets/unused.png'); expect(removed).toHaveBeenCalledWith('misc.xyz');
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(w.find('[data-testid="unreferenced-empty"]').exists()).toBe(true);
    w.unmount();
  });
  it('取消某一条只减少 selected，不调用任何删除；错误可见', async () => {
    h.list.mockResolvedValue(rows);
    const w = mount(UnreferencedAttachments);
    await w.get('[data-testid="unreferenced-attachments"]').trigger('click'); await flushPromises();
    await w.get('[data-testid="unreferenced-item-misc.xyz"]').setValue(false);
    expect(w.get('[data-testid="unreferenced-delete"]').text()).toContain('1');
    h.list.mockRejectedValueOnce(new Error('索引损坏'));
    await w.get('[data-testid="unreferenced-close"]').trigger('click');
    await w.get('[data-testid="unreferenced-attachments"]').trigger('click'); await flushPromises();
    expect(w.get('[data-testid="unreferenced-error"]').text()).toContain('索引损坏');
    w.unmount();
  });
});
