import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const hoisted = vi.hoisted(() => ({ outgoing: vi.fn() }));
vi.mock('@core/ipc/linkCommands', () => ({ linkOutgoing: hoisted.outgoing }));

import { noteContextOf } from '@features/links/noteContext';
import NoteContextPanel from '@features/links/components/NoteContextPanel.vue';
import { useEditorStore } from '@features/editor';

const SRC = ['---', 'title: 季度报告', 'tags: [工作, 项目/alpha]', 'status: draft', 'aliases:', '  - 甲', '  - 乙', '---', '正文 #正文/标签', '```', '#不算', '```'].join('\n');

function buffer(relPath: string, content: string) {
  return { relPath, content, savedContent: content, mtimeMs: 1, saving: false, error: null, conflict: false, replacedAt: 0, diff: null };
}

describe('FR-LAYOUT-03：当前笔记上下文解析', () => {
  it('frontmatter 只读属性 + tags 列表 + 正文 kp_tag；代码块里的 #不算 不收', () => {
    const ctx = noteContextOf(SRC);
    expect(ctx.tags).toEqual(['工作', '项目/alpha', '正文/标签']);
    expect(ctx.properties).toEqual([
      { key: 'title', value: '季度报告' }, { key: 'tags', value: '工作, 项目/alpha' },
      { key: 'status', value: 'draft' }, { key: 'aliases', value: '甲, 乙' },
    ]);
  });
  it('无 frontmatter 时属性为空，正文标签仍可读', () => {
    expect(noteContextOf('前言 #标题与 #标签\n`#行内不是`')).toEqual({ tags: ['标题与', '标签'], properties: [] });
    expect(noteContextOf('没有属性')).toEqual({ tags: [], properties: [] });
  });
});

describe('FR-LAYOUT-03：NoteContextPanel 三页签', () => {
  beforeEach(() => { setActivePinia(createPinia()); hoisted.outgoing.mockReset(); });
  it('标签/属性来自当前缓冲区；切换笔记跟着换；出链点击 resolved 项 emit open', async () => {
    const es = useEditorStore(); es.buffers.push(buffer('a.md', SRC)); es.buffers.push(buffer('b.md', '---\nstate: ok\n---\n#另一/标签'));
    const w = mount(NoteContextPanel, { props: { activeRelPath: 'a.md', tab: 'tags' } }); await flushPromises();
    expect(w.findAll('[data-testid="note-tag"]').map((n) => n.text())).toEqual(['#工作', '#项目/alpha', '#正文/标签']);
    await w.setProps({ tab: 'properties' }); await flushPromises();
    expect(w.get('[data-testid="note-properties-list"]').text()).toContain('季度报告');
    await w.setProps({ tab: 'outgoing' });
    hoisted.outgoing.mockResolvedValue([{ targetRef: 'B', status: 'resolved', linkKind: 'link', line: 3, col: 1, dstRelPath: 'b.md' }]);
    await w.setProps({ activeRelPath: 'b.md' }); await flushPromises();
    expect(hoisted.outgoing).toHaveBeenCalledWith('b.md');
    await w.get('[data-testid="outgoing-item"] button').trigger('click');
    expect(w.emitted('open')?.[0]).toEqual([{ relPath: 'b.md', line: 1 }]);
    await w.setProps({ tab: 'tags' }); await flushPromises();
    expect(w.text()).toContain('#另一/标签');
    w.unmount();
  });
});
