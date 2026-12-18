import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const h = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), read: vi.fn(), write: vi.fn() }));
vi.mock('@core/ipc/commands', () => ({
  vaultStateGet: h.get, vaultStateSet: h.set, noteRead: h.read, noteWrite: h.write,
}));

import { useEditorStore } from '@features/editor';
import {
  EDITOR_SESSION_KEY, parseEditorSession, restoreEditorSession, saveEditorSession, snapshotEditorSession,
} from '@features/editor/stores/editorSession';

describe('FR-LAYOUT-05：编辑标签页 session 解析与恢复', () => {
  beforeEach(() => { setActivePinia(createPinia()); h.get.mockReset(); h.set.mockReset(); h.read.mockReset(); });
  it('解析容错：去重/非法类型/active 不在列表 -> null/上限 100', () => {
    const p = parseEditorSession({ tabs: ['a.md', 'a.md', 7, '', 'b.md'], active: 'gone.md' });
    expect(p).toEqual({ tabs: ['a.md', 'b.md'], active: null, scroll: {} });
    expect(parseEditorSession(null)).toEqual({ tabs: [], active: null, scroll: {} });
    expect(parseEditorSession('{bad json')).toEqual({ tabs: [], active: null, scroll: {} });
    expect(parseEditorSession({ tabs: Array.from({ length: 150 }, (_, i) => `${i}.md`) }).tabs).toHaveLength(100);
  });
  it('restore：逐条 noteRead，失效路径不影响别的 tab；active 仍有效才激活；snapshot 写回原样', async () => {
    h.get.mockResolvedValue({ values: { [EDITOR_SESSION_KEY]: { tabs: ['a.md', 'b.md', 'missing.md'], active: 'b.md', scroll: { 'a.md': 120, 'gone.md': 99 } } } });
    h.read.mockImplementation(async (relPath: string) => {
      if (relPath === 'missing.md') throw new Error('不存在');
      return { relPath, content: `# ${relPath}`, mtimeMs: 1, sizeBytes: 3 };
    });
    const ed = useEditorStore();
    await restoreEditorSession(ed);
    expect(ed.buffers.map((b) => b.relPath)).toEqual(['a.md', 'b.md']);
    expect(ed.activeRelPath).toBe('b.md');
    expect(ed.openError).toContain('不存在');
    expect(ed.scrollTopFor('a.md')).toBe(120);
    expect(ed.scrollTopFor('missing.md')).toBe(0);
    await saveEditorSession(snapshotEditorSession(ed));
    expect(h.set).toHaveBeenCalledWith({ [EDITOR_SESSION_KEY]: { tabs: ['a.md', 'b.md'], active: 'b.md', scroll: { 'a.md': 120 } } });
  });
  it('切库序号失效时不再继续打开 old scope 的 tab', async () => {
    h.get.mockResolvedValue({ values: { [EDITOR_SESSION_KEY]: { tabs: ['a.md'], active: 'a.md' } } });
    h.read.mockResolvedValue({ relPath: 'a.md', content: 'x', mtimeMs: 1, sizeBytes: 1 });
    const ed = useEditorStore();
    await restoreEditorSession(ed, () => false);
    expect(h.read).not.toHaveBeenCalled();
  });
});
