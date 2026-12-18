import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ mentions: vi.fn(), preview: vi.fn(), apply: vi.fn(), rollback: vi.fn() }));
vi.mock('@core/ipc/linkCommands', () => ({
  linkUnlinkedMentions: h.mentions, linkUnlinkedConvertPreview: h.preview,
  linkRewriteApply: h.apply, linkRewriteRollback: h.rollback,
}));

import UnlinkedMentionsPanel from '@features/links/components/UnlinkedMentionsPanel.vue';

const hit = { relPath: 'notes/source.md', line: 2, col: 5, matchedText: 'Target', context: '请看 Target' };

describe('FR-LINK-16：未链接提及 UI', () => {
  beforeEach(() => { h.mentions.mockReset(); h.preview.mockReset(); h.apply.mockReset(); h.rollback.mockReset(); });
  it('列出当前笔记的未链接提及；转为链接→预览→确认 apply→可回滚', async () => {
    h.mentions.mockResolvedValue([]);
    h.mentions.mockResolvedValueOnce([hit]);
    h.preview.mockResolvedValue({ previewId: 'unlinkpreview-1' });
    h.apply.mockResolvedValue({ operationId: 'op-1', fileCount: 1, spanCount: 1 });
    h.rollback.mockResolvedValue(undefined);
    const w = mount(UnlinkedMentionsPanel, { props: { activeRelPath: 'target.md' } });
    await flushPromises();
    expect(h.mentions).toHaveBeenCalledWith('target.md');
    expect(w.get('[data-testid="unlinked-item"]').text()).toContain('请看 Target');
    await w.get('[data-testid="unlinked-convert"]').trigger('click'); await flushPromises();
    expect(h.preview).toHaveBeenCalledWith('notes/source.md', 2, 5, 'target.md');
    expect(w.get('[data-testid="unlinked-preview"]').text()).toContain('Target');
    await w.get('[data-testid="unlinked-confirm"]').trigger('click'); await flushPromises();
    expect(h.apply).toHaveBeenCalledWith('unlinkpreview-1');
    expect(w.emitted('converted')?.[0]).toEqual(['notes/source.md']);
    expect(h.mentions).toHaveBeenCalledTimes(2);
    await w.get('[data-testid="unlinked-rollback"]').trigger('click'); await flushPromises();
    expect(h.rollback).toHaveBeenCalledWith('op-1');
    w.unmount();
  });
  it('失败时显示后端原因；无当前笔记不发请求', async () => {
    h.mentions.mockRejectedValueOnce(new Error('索引坏了'));
    const w = mount(UnlinkedMentionsPanel, { props: { activeRelPath: 'target.md' } }); await flushPromises();
    expect(w.get('[data-testid="unlinked-error"]').text()).toContain('索引坏了');
    const empty = mount(UnlinkedMentionsPanel, { props: { activeRelPath: null } }); await flushPromises();
    expect(h.mentions).toHaveBeenCalledTimes(1);
    expect(empty.text()).toContain('打开一篇笔记');
    w.unmount(); empty.unmount();
  });
});
