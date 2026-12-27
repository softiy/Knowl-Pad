import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn(), rollback: vi.fn() }));
vi.mock('@core/ipc/linkCommands', () => ({
  linkFormatPreview: h.preview,
  linkRewriteApply: h.apply,
  linkRewriteRollback: h.rollback,
}));

import LinkFormatDialog from '@features/links/components/LinkFormatDialog.vue';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.clearAllMocks(); });

describe('FR-LINK-23 LinkFormatDialog', () => {
  it('预览显示受影响文件/差异/跳过项，确认复用 linkRewriteApply，回滚复用 linkRewriteRollback', async () => {
    h.preview.mockResolvedValue({
      previewId: 'lf-1', targetFormat: 'shortest', fileCount: 1, spanCount: 2, createdAtMs: 1,
      edits: [{ relPath: 'a.md', hits: 2, occurrences: [{ line: 1, before: '[[folder/note]]', after: '[[note]]' }] }],
      skipped: ['第 3 行：锚点链接不转换'],
    });
    h.apply.mockResolvedValue({ operationId: 'op-1', fileCount: 1, spanCount: 2 });
    h.rollback.mockResolvedValue(undefined);
    const wrapper = mount(LinkFormatDialog);
    await wrapper.get('[data-testid="link-format-preview"]').trigger('click');
    await flushPromises();
    expect(h.preview).toHaveBeenCalledWith('shortest');
    expect(wrapper.get('[data-testid="link-format-summary"]').text()).toContain('1 个文件、2 处链接');
    expect(wrapper.get('[data-testid="link-format-edits"]').text()).toContain('[[folder/note]]');
    expect(wrapper.get('[data-testid="link-format-skipped"]').text()).toContain('锚点');

    await wrapper.get('[data-testid="link-format-apply"]').trigger('click');
    await flushPromises();
    expect(h.apply).toHaveBeenCalledWith('lf-1');
    expect(wrapper.get('[data-testid="link-format-result"]').text()).toContain('已转换 1 个文件、2 处');
    await wrapper.get('[data-testid="link-format-rollback"]').trigger('click');
    await flushPromises();
    expect(h.rollback).toHaveBeenCalledWith('op-1');
    expect(wrapper.find('[data-testid="link-format-result"]').exists()).toBe(false);
  });

  it('切换方向重新预览，空预览不可确认', async () => {
    h.preview.mockResolvedValue({ previewId: 'lf-2', targetFormat: 'fullRelative', fileCount: 0, spanCount: 0, edits: [], skipped: [], createdAtMs: 2 });
    const wrapper = mount(LinkFormatDialog);
    await wrapper.get('[data-testid="link-format-target"]').setValue('fullRelative');
    await wrapper.get('[data-testid="link-format-preview"]').trigger('click');
    await flushPromises();
    expect(h.preview).toHaveBeenCalledWith('fullRelative');
    expect(wrapper.get('[data-testid="link-format-apply"]').attributes('disabled')).toBeDefined();
  });
});
