import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

/**
 * 链接面板（FR-LINK-10~22）：
 * 反链分组与**普通/嵌入分开计数**（FR-LINK-14/15）、四类清单的页签计数、
 * 以及改写的**两步确认**（FR-FILE-21 + PRD §5.3.3 的 preview_id 流程）。
 */
const hoisted = vi.hoisted(() => ({
  backlinks: vi.fn(),
  dangling: vi.fn(),
  ambiguous: vi.fn(),
  orphans: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
  rollback: vi.fn(),
  resolveAmbiguous: vi.fn(),
}));

vi.mock('@core/ipc/linkCommands', () => ({
  linkBacklinks: hoisted.backlinks,
  linkDanglingList: hoisted.dangling,
  linkAmbiguousList: hoisted.ambiguous,
  linkOrphanList: hoisted.orphans,
  linkRewritePreview: hoisted.preview,
  linkRewriteApply: hoisted.apply,
  linkRewriteRollback: hoisted.rollback,
  linkResolveAmbiguous: hoisted.resolveAmbiguous,
}));
vi.mock('@core/ipc/events', () => ({
  onIndexCompleted: vi.fn(async () => () => {}),
  onFsCreated: vi.fn(async () => () => {}),
  onFsModified: vi.fn(async () => () => {}),
  onFsRemoved: vi.fn(async () => () => {}),
  onFsRenamed: vi.fn(async () => () => {}),
}));

import LinksPanel from '@features/links/components/LinksPanel.vue';
import RewriteConfirmDialog from '@features/links/components/RewriteConfirmDialog.vue';
import { useLinksStore } from '@features/links/stores/links';

describe('链接面板', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.backlinks.mockReset().mockResolvedValue([
      { srcRelPath: 'a.md', srcName: 'a.md', linkCount: 2, embedCount: 1, items: [
        { line: 3, col: 1, linkKind: 'wikilink', alias: '别名', snippet: { lines: [{ line: 3, text: '见 [[b]]', isLinkLine: true }], highlightLine: 3, highlightStart: 2, highlightEnd: 8 } },
        { line: 9, col: 1, linkKind: 'embed', snippet: null },
      ] },
    ]);
    hoisted.dangling.mockReset().mockResolvedValue({ items: [{ targetRef: 'missing', refCount: 4, sourceCount: 2, sampleSources: ['a.md'] }], total: 1 });
    hoisted.ambiguous.mockReset().mockResolvedValue({ items: [{ targetRef: 'note', candidates: ['f1/note.md', 'f2/note.md'], refCount: 10, linkIds: [11, 12] }], total: 1 });
    hoisted.orphans.mockReset().mockResolvedValue({ items: ['solo.md'], total: 1 });
    hoisted.preview.mockReset();
    hoisted.apply.mockReset();
    hoisted.rollback.mockReset();
    hoisted.resolveAmbiguous.mockReset().mockResolvedValue({ operationId: 'op-x', fileCount: 1, spanCount: 1 });
  });

  it('四个页签显示各自的计数', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' } });
    await flushPromises();
    expect(w.get('[data-testid="links-tab-backlinks"]').text()).toContain('反链 2');
    expect(w.get('[data-testid="links-tab-dangling"]').text()).toContain('悬空 1');
    expect(w.get('[data-testid="links-tab-ambiguous"]').text()).toContain('歧义 1');
    expect(w.get('[data-testid="links-tab-orphans"]').text()).toContain('孤立 1');
  });

  it('反链按来源分组，并**分开**显示普通链接与嵌入计数（FR-LINK-14/15）', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' } });
    await flushPromises();
    expect(w.get('[data-testid="backlink-summary"]').text()).toContain('反链 2 条');
    expect(w.get('[data-testid="backlink-summary"]').text()).toContain('嵌入 1 处');
    expect(w.get('[data-testid="backlink-counts"]').text()).toContain('链接 2');
    expect(w.get('[data-testid="backlink-counts"]').text()).toContain('嵌入 1');
    const items = w.findAll('[data-testid="backlink-item"]');
    expect(items.length).toBe(2);
    await items[0].trigger('click');
    expect(w.emitted('open')?.[0]?.[0]).toEqual({ relPath: 'a.md', line: 3 });
  });

  it('没有打开笔记时给出提示而不是空列表', async () => {
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    expect(w.find('[data-testid="links-no-note"]').exists()).toBe(true);
    expect(hoisted.backlinks).not.toHaveBeenCalled();
  });

  it('歧义页签为组内每条链接渲染独立行，指定一条只 resolve 那一条（AC-LINK-04）', async () => {
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    await w.get('[data-testid="links-tab-ambiguous"]').trigger('click');
    expect(w.get('[data-testid="ambiguous-item"]').text()).toContain('10 处引用');
    expect(w.get('[data-testid="ambiguous-item"]').text()).toContain('f1/note.md');
    // 组级提示保留：强调组内逐条指定，不再"整组全部指定"
    expect(w.get('[data-testid="ambiguous-group-hint"]').text()).toContain('分别指定');
    const rows = w.findAll('[data-testid="ambiguous-link-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.attributes('data-link-id')).toBe('11');
    expect(rows[1]?.attributes('data-link-id')).toBe('12');
    const selects = w.findAll('[data-testid="ambiguous-choose"]');
    const buttons = w.findAll('[data-testid="ambiguous-resolve"]');
    expect(selects).toHaveLength(2);
    expect(buttons).toHaveLength(2);
    // 未选目标时各自按钮禁用
    expect(buttons[0]?.attributes('disabled')).toBeDefined();
    expect(buttons[1]?.attributes('disabled')).toBeDefined();

    // 只给第 1 条选目标：只 resolve linkId=11，另一条（12）保持不变
    await selects[0]!.setValue('f2/note.md');
    expect(buttons[0]?.attributes('disabled')).toBeUndefined();
    expect(buttons[1]?.attributes('disabled')).toBeDefined();
    await buttons[0]!.trigger('click');
    await flushPromises();
    expect(hoisted.resolveAmbiguous).toHaveBeenCalledTimes(1);
    expect(hoisted.resolveAmbiguous).toHaveBeenCalledWith(11, 'f2/note.md');
    expect(hoisted.resolveAmbiguous).not.toHaveBeenCalledWith(12, expect.anything());
  });

  it('逐条指定：某一条失败只显示错误、不影响另一条；成功只 resolve 所点的那条', async () => {
    hoisted.resolveAmbiguous.mockRejectedValueOnce({ code: 'E_REWRITE_FAILED', message: '改写失败：没有写入权限' });
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    await w.get('[data-testid="links-tab-ambiguous"]').trigger('click');
    const selects = w.findAll('[data-testid="ambiguous-choose"]');
    const buttons = w.findAll('[data-testid="ambiguous-resolve"]');
    await selects[0]!.setValue('f1/note.md');
    await buttons[0]!.trigger('click');
    await flushPromises();
    expect(w.get('[data-testid="links-action-error"]').text()).toContain('没有写入权限');
    expect(hoisted.resolveAmbiguous).toHaveBeenCalledTimes(1);
    expect(hoisted.resolveAmbiguous).toHaveBeenCalledWith(11, 'f1/note.md');
    expect(hoisted.resolveAmbiguous).not.toHaveBeenCalledWith(12, expect.anything());

    // 另一条（12）仍可单独指定，成功后错误提示清掉
    await selects[1]!.setValue('f2/note.md');
    await buttons[1]!.trigger('click');
    await flushPromises();
    expect(hoisted.resolveAmbiguous).toHaveBeenCalledWith(12, 'f2/note.md');
    expect(w.find('[data-testid="links-action-error"]').exists()).toBe(false);
  });
});

describe('链接面板：其余页签与边界', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.backlinks.mockReset().mockResolvedValue([]);
    hoisted.dangling.mockReset().mockResolvedValue({ items: [{ targetRef: 'missing', refCount: 4, sourceCount: 2, sampleSources: ['a.md'] }], total: 1 });
    hoisted.ambiguous.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.orphans.mockReset().mockResolvedValue({ items: ['solo.md'], total: 1 });
  });

  it('悬空页签列出处数与来源数（FR-LINK-20）', async () => {
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    await w.get('[data-testid="links-tab-dangling"]').trigger('click');
    const item = w.get('[data-testid="dangling-item"]');
    expect(item.text()).toContain('missing');
    expect(item.text()).toContain('被 4 处引用');
    expect(item.text()).toContain('2 篇');
    await w.get('[data-testid="dangling-create"]').trigger('click');
    expect(w.emitted('create')?.[0]).toEqual(['missing']);
  });

  it('孤立页签点击即打开该笔记（FR-LINK-21 / FR-LINK-13）', async () => {
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    await w.get('[data-testid="links-tab-orphans"]').trigger('click');
    const btn = w.get('[data-testid="orphan-item"] button');
    expect(btn.text()).toBe('solo.md');
    await btn.trigger('click');
    expect(w.emitted('open')?.[0]?.[0]).toEqual({ relPath: 'solo.md', line: 1 });
  });

  it('空清单给出提示而不是空白（悬空与歧义都为空时）', async () => {
    hoisted.dangling.mockResolvedValue({ items: [], total: 0 });
    hoisted.ambiguous.mockResolvedValue({ items: [], total: 0 });
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    await w.get('[data-testid="links-tab-dangling"]').trigger('click');
    expect(w.get('[data-testid="links-dangling"]').text()).toContain('没有悬空链接');
    await w.get('[data-testid="links-tab-ambiguous"]').trigger('click');
    expect(w.get('[data-testid="links-ambiguous"]').text()).toContain('没有歧义链接');
  });

  it('查询失败时面板显示可见错误（R-15），卸载时退订（不留悬挂订阅）', async () => {
    hoisted.dangling.mockRejectedValue(new Error('boom'));
    const w = mount(LinksPanel, { props: {} });
    await flushPromises();
    expect(w.get('[data-testid="links-error"]').text()).toBeTruthy();

    // 审计（弱用例）：此前这里只有 `w.unmount(); // 覆盖 onUnmounted → links.dispose()` ——
    // 用例名声称"卸载时退订（不留悬挂订阅）"，却**没有任何断言**：声称 ≠ 验证。
    // 现在真的断言 dispose 被调用过。
    const store = useLinksStore();
    const dispose = vi.spyOn(store, 'dispose');
    w.unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('改写两步确认（FR-FILE-21 / PRD 的 preview_id）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.preview.mockReset().mockResolvedValue({
      previewId: 'p1', fromRef: 'A', toRef: 'B', fileCount: 2, spanCount: 3,
      skipped: ['blocked.md（读取失败：文件可能已被移走或没有权限）'],
      edits: [
        { relPath: 'a.md', hits: 2, occurrences: [
          { line: 3, before: '[[A]]', after: '[[B]]' },
          { line: 5, before: '[[A|别名]]', after: '[[B|别名]]' },
        ] },
        { relPath: 'b.md', hits: 1, occurrences: [] },
      ], createdAtMs: 1,
    });
    hoisted.apply.mockReset().mockResolvedValue({ operationId: 'op1', fileCount: 2, spanCount: 3 });
    hoisted.rollback.mockReset().mockResolvedValue(undefined);
  });

  it('被跳过的文件必须在预览里显式警告（审计 R3）', async () => {
    const w = mount(RewriteConfirmDialog);
    await w.get('[data-testid="rewrite-from"]').setValue('A');
    await w.get('[data-testid="rewrite-to"]').setValue('B');
    await w.get('[data-testid="rewrite-preview"]').trigger('click');
    await flushPromises();
    const warn = w.get('[data-testid="rewrite-skipped"]');
    expect(warn.text()).toContain('不会被处理');
    expect(warn.text()).toContain('blocked.md');
    expect(warn.text()).toContain('悬空');
  });

  it('预览只读展示"将修改 N 个文件中的 M 处"，确认后才执行并可回滚', async () => {
    const w = mount(RewriteConfirmDialog);
    await w.get('[data-testid="rewrite-from"]').setValue('A');
    await w.get('[data-testid="rewrite-to"]').setValue('B');
    await w.get('[data-testid="rewrite-preview"]').trigger('click');
    await flushPromises();
    expect(w.get('[data-testid="rewrite-preview-summary"]').text()).toContain('将修改 2 个文件中的 3 处链接');
    // 逐处差异：让人看到每一处的原文 → 新文（§6.1.1）
    const diffs = w.findAll('[data-testid="rewrite-preview-diff"] li');
    expect(diffs.length).toBe(2);
    expect(diffs[0].text()).toContain('第 3 行');
    expect(diffs[0].text()).toContain('[[A]]');
    expect(diffs[0].text()).toContain('[[B]]');
    expect(diffs[1].text()).toContain('[[A|别名]]');
    expect(hoisted.apply).not.toHaveBeenCalled();

    await w.get('[data-testid="rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenCalledWith('p1');
    expect(w.get('[data-testid="rewrite-applied"]').text()).toContain('已改写 2 个文件 / 3 处');

    await w.get('[data-testid="rewrite-rollback"]').trigger('click');
    await flushPromises();
    expect(hoisted.rollback).toHaveBeenCalledWith('op1');
  });
});

describe('反链分组折叠（FR-LINK-14）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.backlinks.mockReset().mockResolvedValue([
      { srcRelPath: 'n0.md', srcName: 'n0.md', linkCount: 1, embedCount: 0, items: [{ line: 1, col: 1, linkKind: 'wikilink', snippet: null }] },
      { srcRelPath: 'n1.md', srcName: 'n1.md', linkCount: 1, embedCount: 0, items: [{ line: 2, col: 1, linkKind: 'wikilink', snippet: null }] },
    ]);
    hoisted.dangling.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.ambiguous.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.orphans.mockReset().mockResolvedValue({ items: [], total: 0 });
  });

  it('点击来源可折叠/展开该组', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' } });
    await flushPromises();
    expect(w.findAll('[data-testid="backlink-item"]').length).toBe(2);
    await w.get('[data-testid="backlink-toggle-n0.md"]').trigger('click');
    expect(w.findAll('[data-testid="backlink-item"]').length).toBe(1);
    await w.get('[data-testid="backlink-toggle-n0.md"]').trigger('click');
    expect(w.findAll('[data-testid="backlink-item"]').length).toBe(2);
  });
});

describe('反链虚拟滚动（FR-LINK-18：超过 500 条）', () => {
  const make = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      srcRelPath: 'n' + i + '.md',
      srcName: 'n' + i + '.md',
      linkCount: 1,
      embedCount: 0,
      items: [{ line: 1, col: 1, linkKind: 'wikilink', snippet: null }],
    }));

  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.backlinks.mockReset().mockResolvedValue(make(600));
    hoisted.dangling.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.ambiguous.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.orphans.mockReset().mockResolvedValue({ items: [], total: 0 });
  });

  it('600 个来源时只渲染视口内的少数分组，并给出虚拟滚动提示', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' }, attachTo: document.body });
    await flushPromises();
    const rendered = w.findAll('[data-testid="backlink-group"]').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(60);
    expect(w.get('[data-testid="backlink-virtual-hint"]').text()).toContain('共 600 个来源');
    w.unmount();
  });

  it('滚动后渲染的窗口跟着移动（首组不再渲染）', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' }, attachTo: document.body });
    await flushPromises();
    const host = w.get('[data-testid="backlink-panel"]');
    const el = host.element as HTMLElement;
    el.scrollTop = 4000;
    await host.trigger('scroll');
    await flushPromises();
    const names = w.findAll('[data-testid="backlink-group"]').map((n) => n.text());
    expect(names.length).toBeGreaterThan(0);
    expect(names.some((x) => x.includes('n0.md'))).toBe(false);
    w.unmount();
  });
});

/**
 * P0-04 收敛：改名统一走文件树入口（RenameRewriteDialog，见 rename-rewrite.spec.ts）。
 * LinksPanel 的批量改写只做**纯链接改写**，不再提供"同时改名"（避免两条 rename 语义冲突）。
 */
describe('批量改写不再提供"同时改名"（P0-04：改名统一走文件树入口）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.preview.mockReset().mockResolvedValue({
      previewId: 'p9',
      skipped: [], fromRef: 'A', toRef: 'B', fileCount: 1, spanCount: 1,
      edits: [{ relPath: 'a.md', hits: 1, occurrences: [] }], createdAtMs: 1,
    });
    hoisted.apply.mockReset().mockResolvedValue({ operationId: 'op9', fileCount: 1, spanCount: 1 });
  });

  it('RewriteConfirmDialog 只做纯批量改写：预览/执行都不带 rename 规格，也不渲染同时改名输入', async () => {
    const w = mount(RewriteConfirmDialog);
    expect(w.find('[data-testid="rewrite-also-rename"]').exists()).toBe(false);
    expect(w.find('[data-testid="rewrite-rename-to"]').exists()).toBe(false);
    await w.get('[data-testid="rewrite-from"]').setValue('A');
    await w.get('[data-testid="rewrite-to"]').setValue('B');
    await w.get('[data-testid="rewrite-preview"]').trigger('click');
    await flushPromises();
    expect(hoisted.preview).toHaveBeenLastCalledWith('A', 'B');
    await w.get('[data-testid="rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenLastCalledWith('p9');
  });

  it('LinksPanel 的批量改写区不再把当前笔记当成 renameFrom（不会出现同时改名入口）', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' } });
    await flushPromises();
    expect(w.find('[data-testid="rewrite-also-rename"]').exists()).toBe(false);
    expect(w.find('[data-testid="rewrite-rename-to"]').exists()).toBe(false);
  });
});

/**
 * 9.6 串状态回归：编辑区切换/关闭当前笔记时，反链面板必须跟着换目标。
 * 修复前只在 onMounted 取一次 activeRelPath ⇒ 打开另一篇笔记后面板仍显示上一篇的反链。
 */
describe('反链跟随当前笔记（9.6）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    hoisted.backlinks.mockReset().mockResolvedValue([
      { srcRelPath: 'a.md', srcName: 'a.md', linkCount: 1, embedCount: 0, items: [{ line: 1, col: 1, linkKind: 'wikilink', snippet: null }] },
    ]);
    hoisted.dangling.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.ambiguous.mockReset().mockResolvedValue({ items: [], total: 0 });
    hoisted.orphans.mockReset().mockResolvedValue({ items: [], total: 0 });
  });

  it('prop 变化即按新笔记重查；关闭笔记后清空并显示提示', async () => {
    const w = mount(LinksPanel, { props: { activeRelPath: 'b.md' } });
    await flushPromises();
    expect(hoisted.backlinks).toHaveBeenCalledWith('b.md');
    expect(w.find('[data-testid="backlink-group"]').exists()).toBe(true);

    hoisted.backlinks.mockClear();
    hoisted.backlinks.mockResolvedValue([]);
    await w.setProps({ activeRelPath: 'c.md' });
    await flushPromises();
    expect(hoisted.backlinks).toHaveBeenCalledWith('c.md');

    await w.setProps({ activeRelPath: null });
    await flushPromises();
    expect(w.find('[data-testid="links-no-note"]').exists()).toBe(true); // 不再显示上一篇的反链
    expect(w.find('[data-testid="backlink-group"]').exists()).toBe(false);
  });
});
