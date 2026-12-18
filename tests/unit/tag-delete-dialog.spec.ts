import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn(), rollback: vi.fn() }));
vi.mock('@core/ipc/tagCommands', () => ({ tagDeletePreview: h.preview, tagDeleteApply: h.apply }));
vi.mock('@core/ipc/linkCommands', () => ({ linkRewriteRollback: h.rollback }));

import TagDeleteDialog from '@features/tags/components/TagDeleteDialog.vue';

const PREVIEW = {
  previewId: 'tagdelpreview-1', fromRef: 'old', toRef: '', fileCount: 1, spanCount: 2,
  skipped: [], createdAtMs: 1,
  edits: [{ relPath: 'a.md', hits: 2, occurrences: [{ line: 1, before: '#old', after: '' }] }],
};

describe('FR-TAG-11：TagDeleteDialog 预览→确认→回滚', () => {
  beforeEach(() => { h.preview.mockReset(); h.apply.mockReset(); h.rollback.mockReset(); });
  it('预填选中标签；预览成功后确认调用 tag_delete_apply；可回滚已完成操作', async () => {
    h.preview.mockResolvedValue(PREVIEW);
    h.apply.mockResolvedValue({ operationId: 'op-1', fileCount: 1, spanCount: 2 });
    h.rollback.mockResolvedValue(undefined);
    const w = mount(TagDeleteDialog, { props: { tagNorm: 'old' } });
    expect((w.get('[data-testid="rewrite-from"]').element as HTMLInputElement).value).toBe('old');
    expect(w.find('[data-testid="rewrite-to"]').exists()).toBe(false);
    expect(w.get('[data-testid="rewrite-preview"]').attributes('disabled')).toBeUndefined();
    await w.get('[data-testid="rewrite-preview"]').trigger('click'); await flushPromises();
    expect(h.preview).toHaveBeenCalledWith('old');
    expect(w.get('[data-testid="rewrite-preview-summary"]').text()).toContain('2 处标签');
    expect(w.text()).toContain('#old');
    await w.get('[data-testid="rewrite-apply"]').trigger('click'); await flushPromises();
    expect(h.apply).toHaveBeenCalledWith('old', 'tagdelpreview-1');
    expect(w.emitted('deleted')?.[0]).toEqual([{ operationId: 'op-1', fileCount: 1, spanCount: 2 }]);
    await w.get('[data-testid="rewrite-rollback"]').trigger('click'); await flushPromises();
    expect(h.rollback).toHaveBeenCalledWith('op-1');
    w.unmount();
  });
  it('预览失败时原样显示后端原因，且不会调用 apply', async () => {
    h.preview.mockRejectedValue({ code: 'E_FILE_NOT_FOUND', message: '标签不存在：old' });
    const w = mount(TagDeleteDialog, { props: { tagNorm: 'old' } });
    await w.get('[data-testid="rewrite-preview"]').trigger('click'); await flushPromises();
    expect(w.get('[data-testid="rewrite-error"]').text()).toContain('标签不存在：old');
    expect(w.find('[data-testid="rewrite-apply"]').exists()).toBe(false); expect(h.apply).not.toHaveBeenCalled();
    w.unmount();
  });
});
