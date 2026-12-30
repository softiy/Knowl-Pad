import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 适配器替身：只验证视图与适配器的交互契约（真实内核的测试在 editor-adapter.spec.ts）。 */
const hoisted = vi.hoisted(() => {
  const adapter = {
    mount: vi.fn(),
    getValue: vi.fn(() => ''),
    setValue: vi.fn(),
    on: vi.fn(),
    insertLink: vi.fn(),
    insertText: vi.fn(() => true),
    triggerSuggest: vi.fn(),
    find: vi.fn((): { from: number; to: number; text: string }[] => []),
    // 阅读态跳转走 `editor.reveal` → consumeReveal 会问适配器要 `revealLine`（缺了会 unhandled rejection）
    revealLine: vi.fn(() => true),
    focusEditor: vi.fn(),
    replace: vi.fn(() => ({ replaced: 0 })),
    destroy: vi.fn(),
  };
  return { adapter };
});

vi.mock('@features/editor/adapter', () => ({
  createEditorAdapter: () => hoisted.adapter,
  currentEngine: () => 'md-editor-v3',
}));

vi.mock('@core/ipc/commands', () => ({
  noteRead: vi.fn(),
  noteWrite: vi.fn(),
  // DEBT-30：编辑器启动时读一次持久化的防抖时长（替身给空值 ⇒ 用默认）
  preferenceGet: vi.fn(async () => ({ values: {} })),
}));
// 阅读态的链接状态来自 `link_outgoing`（索引裁决）：这里替身，好让"悬空/已裁决"两种情形都可控
vi.mock('@core/ipc/linkCommands', () => ({ linkOutgoing: vi.fn(async () => []) }));

/** AC-LINK-05：锚点警示条订阅索引完成 / 文件变更事件；这里捕获 handler 供用例手动触发。 */
const eventsHoisted = vi.hoisted(() => ({
  indexCompleted: [] as (() => void)[],
  fsModified: [] as (() => void)[],
}));
vi.mock('@core/ipc/events', () => ({
  onIndexCompleted: async (handler: () => void) => {
    eventsHoisted.indexCompleted.push(handler);
    return () => {};
  },
  onFsModified: async (handler: () => void) => {
    eventsHoisted.fsModified.push(handler);
    return () => {};
  },
}));

import { noteRead, noteWrite } from '@core/ipc/commands';
import { EditorView, MarkdownView, useEditorStore } from '@features/editor';

const mRead = vi.mocked(noteRead);
const mWrite = vi.mocked(noteWrite);

function note(relPath: string, content: string, mtimeMs = 100) {
  return { relPath, content, mtimeMs, sizeBytes: content.length };
}

async function mountView() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(EditorView, { global: { plugins: [pinia] } });
  await flushPromises();
  return { wrapper, store: useEditorStore() };
}

describe('EditorView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mRead.mockResolvedValue(note('a.md', '原始'));
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
  });

  it('无打开笔记时给出空状态，并已挂载内核', async () => {
    const { wrapper } = await mountView();
    expect(wrapper.find('[data-testid="editor-empty"]').exists()).toBe(true);
    expect(hoisted.adapter.mount).toHaveBeenCalledTimes(1);
  });

  it('FR-EDITOR-04：三态切换（纯编辑 / 分屏 / 纯阅读）', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    // v-show 的契约就是 display 切换：直接断言内联样式，比 isVisible() 在 jsdom 下更可靠
    const display = (testid: string): string =>
      (wrapper.find(`[data-testid="${testid}"]`).element as HTMLElement).style.display;
    expect(display('editor-host')).not.toBe('none');
    expect(display('editor-preview')).toBe('none');
    // 2026-12-16 内存优化（NFR-PERF-13）：纯编辑态不挂载 MarkdownView，分屏/阅读态才挂载
    expect(wrapper.findComponent(MarkdownView).exists()).toBe(false);

    await wrapper.find('[data-testid="mode-split"]').trigger('click');
    expect(display('editor-host')).not.toBe('none');
    expect(display('editor-preview')).not.toBe('none');
    await vi.waitFor(() => expect(wrapper.findComponent(MarkdownView).exists()).toBe(true));

    await wrapper.find('[data-testid="mode-read"]').trigger('click');
    expect(display('editor-host')).toBe('none');
    expect(display('editor-preview')).not.toBe('none');
  });

  it('切换标签会把内容灌进内核（程序化写入）', async () => {
    const { store } = await mountView();
    mRead.mockResolvedValue(note('a.md', '内容A'));
    await store.openNote('a.md');
    await flushPromises();
    expect(hoisted.adapter.setValue).toHaveBeenCalledWith('内容A');
  });

  it('FR-EDITOR-32：脏标签显示标记，关闭前必须确认', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(false);

    store.updateContent('a.md', '改了');
    await flushPromises();
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(true);

    await wrapper.find('[data-testid="tab-close"]').trigger('click');
    expect(wrapper.find('[data-testid="close-confirm"]').exists()).toBe(true);
    expect(store.buffers).toHaveLength(1);

    const discard = wrapper.findAll('[data-testid="close-confirm"] button').find((b) => b.text() === '放弃修改');
    await discard?.trigger('click');
    expect(store.buffers).toHaveLength(0);
  });

  it('FR-EDITOR-32：关闭脏标签时可选「保存并关闭」', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    store.updateContent('a.md', '需要保存的修改');
    await flushPromises();
    await wrapper.find('[data-testid="tab-close"]').trigger('click');
    const saveAndClose = wrapper
      .findAll('[data-testid="close-confirm"] button')
      .find((b) => b.text() === '保存并关闭');
    await saveAndClose?.trigger('click');
    await flushPromises();
    expect(mWrite).toHaveBeenCalledWith('a.md', '需要保存的修改', 100);
    expect(store.buffers).toHaveLength(0);
  });
  it('R-07：保存失败时「保存并关闭」必须保留标签并提示', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    store.updateContent('a.md', '写不进去的内容');
    mWrite.mockRejectedValueOnce({ code: 'E_PERMISSION_DENIED', message: '没有写入权限' });
    await flushPromises();
    await wrapper.find('[data-testid="tab-close"]').trigger('click');
    const saveAndClose = wrapper
      .findAll('[data-testid="close-confirm"] button')
      .find((b) => b.text() === '保存并关闭');
    await saveAndClose?.trigger('click');
    await flushPromises();
    expect(store.buffers).toHaveLength(1);
    expect(wrapper.find('[data-testid="close-save-failed"]').exists()).toBe(true);
  });
  it('FR-EDITOR-34：冲突时展示三选项并回调 store', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    const resolve = vi.spyOn(store, 'resolveConflict').mockResolvedValue(undefined);
    store.buffers[0].conflict = true;
    await flushPromises();
    expect(wrapper.find('[data-testid="conflict-bar"]').exists()).toBe(true);

    const buttons = wrapper.findAll('[data-testid="conflict-bar"] button').map((b) => b.text());
    expect(buttons).toContain('加载外部版本');
    expect(buttons).toContain('保留我的版本并覆盖');
    expect(buttons).toContain('查看差异');

    await wrapper.findAll('[data-testid="conflict-bar"] button')[0].trigger('click');
    expect(resolve).toHaveBeenCalledWith('a.md', 'loadExternal');
  });

  it('FR-EDITOR-31：Mod+S 触发立即保存（快捷键走 core/shortcut）', async () => {
    const { store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(save).toHaveBeenCalledWith('a.md');
  });

  it('ED-01：卸载时销毁内核并注销快捷键', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
    wrapper.unmount();
    expect(hoisted.adapter.destroy).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(save).not.toHaveBeenCalled();
  });

  it('FR-EDITOR-35：拖拽排序标签', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await store.openNote('b.md');
    await flushPromises();
    await wrapper.find('[data-testid="tab-a.md"]').trigger('dragstart');
    await wrapper.find('[data-testid="tab-b.md"]').trigger('drop');
    expect(store.buffers.map((x) => x.relPath)).toEqual(['b.md', 'a.md']);
  });

  it('FR-EDITOR-35：中键关闭标签', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    await wrapper.find('[data-testid="tab-a.md"]').trigger('auxclick', { button: 1 });
    expect(store.buffers).toHaveLength(0);
  });

  it('FR-EDITOR-35：右键菜单可关闭右侧（未保存先确认）', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await store.openNote('b.md');
    store.updateContent('b.md', '未保存');
    await flushPromises();
    await wrapper.find('[data-testid="tab-a.md"]').trigger('contextmenu');
    const closeRight = wrapper.findAll('[data-testid="tab-menu"] button').find((x) => x.text() === '关闭右侧');
    await closeRight?.trigger('click');
    expect(wrapper.find('[data-testid="close-confirm"]').exists()).toBe(true);
    expect(store.buffers).toHaveLength(2);
    const discard = wrapper.findAll('[data-testid="close-confirm"] button').find((x) => x.text() === '放弃修改');
    await discard?.trigger('click');
    expect(store.buffers.map((x) => x.relPath)).toEqual(['a.md']);
  });

  it('FR-EDITOR-09：查找替换面板统计命中并执行全部替换', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    hoisted.adapter.find.mockReturnValue([
      { from: 0, to: 3, text: 'foo' },
      { from: 8, to: 11, text: 'foo' },
    ]);
    await wrapper.find('[data-testid="find-toggle"]').trigger('click');
    expect(wrapper.find('[data-testid="find-panel"]').exists()).toBe(true);
    await wrapper.find('[data-testid="find-query"]').setValue('foo');
    expect(wrapper.find('[data-testid="find-count"]').text()).toContain('2');
    // 定位请求必须带 focus:false：焦点留在查找框，连续跳转/继续输入才不会被编辑器抢走（10.1/10.2）
    expect(hoisted.adapter.revealLine).toHaveBeenLastCalledWith(1, { start: 0, end: 3 }, { focus: false });
    await wrapper.find('[data-testid="find-replacement"]').setValue('bar');
    hoisted.adapter.find.mockReturnValueOnce([
      { from: 0, to: 3, text: 'foo' },
      { from: 8, to: 11, text: 'foo' },
    ]);
    hoisted.adapter.find.mockReturnValue([]);
    await wrapper.find('[data-testid="replace-all"]').trigger('click');
    expect(hoisted.adapter.replace).toHaveBeenCalledWith(
      [
        { from: 0, to: 3, text: 'foo' },
        { from: 8, to: 11, text: 'foo' },
      ],
      'bar',
    );
    expect(wrapper.find('[data-testid="find-count"]').text()).toContain('0');
  });

  it('「加载外部版本」会显式回灌内核（replacedAt 信号）', async () => {
    const { store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    hoisted.adapter.setValue.mockClear();
    mRead.mockResolvedValueOnce(note('a.md', '外部版本', 500));
    await store.resolveConflict('a.md', 'loadExternal');
    await flushPromises();
    expect(hoisted.adapter.setValue).toHaveBeenCalledWith('外部版本');
  });

  it('无效正则给出可见提示，面板不静默失效', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    hoisted.adapter.find.mockImplementationOnce(() => {
      throw { code: 'E_INVALID_INPUT', message: '正则表达式无效：未闭合的字符类' };
    });
    await wrapper.find('[data-testid="find-toggle"]').trigger('click');
    await wrapper.find('[data-testid="find-query"]').setValue('[');
    await flushPromises();
    const err = wrapper.find('[data-testid="find-error"]');
    expect(err.exists()).toBe(true);
    expect(err.text()).toContain('正则表达式无效');
  });
  it('AC-EDITOR-06（结构保证）：保存不会重置内核内容，撤销栈不会被清空', async () => {
    const { store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    hoisted.adapter.setValue.mockClear();
    store.updateContent('a.md', '编辑后');
    await store.save('a.md');
    await flushPromises();
    // 保存只走 note_write，**从不**回灌内核：内核自带的撤销历史因此保持（真机深度由 M8 的正式验证覆盖）
    expect(hoisted.adapter.setValue).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledWith('a.md', '编辑后', 100);
  });
  it('自动保存时长可配置（FR-EDITOR-30）', async () => {
    const { wrapper, store } = await mountView();
    await wrapper.find('[data-testid="autosave-delay"]').setValue('3000');
    expect(store.autosaveDelayMs).toBe(3000);
  });
});

describe('EditorView：阅读态的点击路由（FR-EDITOR-25/27、FR-TAG-05）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
  });

  async function mountWithContent(content: string) {
    const { wrapper, store } = await mountView();
    mRead.mockResolvedValue(note('a.md', content));
    await store.openNote('a.md');
    await flushPromises();
    await wrapper.find('[data-testid="mode-read"]').trigger('click');
    await flushPromises();
    return { wrapper, store };
  }

  it('点击正文标签 ⇒ 发出 tag（上层据此打开标签面板并选中）', async () => {
    const { wrapper } = await mountWithContent('这是 #项目/alpha');
    await wrapper.find('[data-kp-tag]').trigger('click');
    expect(wrapper.emitted('tag')?.[0]).toEqual(['项目/alpha']);
  });

  it('注入 openTag 时直接调用它（布局用的就是这条通路）', async () => {
    const openTag = vi.fn();
    const { wrapper } = await mountWithContent('这是 #标签');
    await wrapper.setProps({ openTag });
    await wrapper.find('[data-kp-tag]').trigger('click');
    expect(openTag).toHaveBeenCalledWith('标签');
  });

  it('Ctrl+点击内部链接 ⇒ 走 openLink（缺省回落 editor.reveal）', async () => {
    const openLink = vi.fn();
    const { wrapper } = await mountWithContent('见 [[笔记A]]');
    await wrapper.setProps({ openLink });
    await wrapper.find('[data-kp-link]').trigger('click', { ctrlKey: true });
    expect(openLink).toHaveBeenCalledWith('笔记A');
  });

  it('普通点击**已裁决**链接 ⇒ 不动作（不误跳，也不当成创建）', async () => {
    const openLink = vi.fn();
    const { wrapper } = await mountWithContent('见 [[笔记A]]');
    await wrapper.setProps({ openLink });
    await wrapper.find('[data-kp-link]').trigger('click');
    expect(openLink).not.toHaveBeenCalled();
    expect(wrapper.emitted('create')).toBeUndefined();
  });

  it('普通点击**悬空**链接 ⇒ 发出 create（带 .md 的建议名，FR-EDITOR-27）', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockResolvedValue([
      { targetRef: '缺笔记', status: 'dangling', linkKind: 'wikilink', line: 1, col: 1, dstRelPath: null, anchorMissing: false },
    ]);
    const createNote = vi.fn();
    const { wrapper } = await mountWithContent('见 [[缺笔记]]');
    await wrapper.setProps({ createNote });
    const expected = wrapper.find('[data-kp-link]');
    await flushPromises();
    await expected.trigger('click');
    expect(createNote).toHaveBeenCalledWith('缺笔记.md');
  });

  it('悬空链接带目录时只取文件名作为建议名（`notes/缺笔记` ⇒ `缺笔记.md`）', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockResolvedValue([
      { targetRef: 'notes/缺笔记', status: 'dangling', linkKind: 'wikilink', line: 1, col: 1, dstRelPath: null, anchorMissing: false },
    ]);
    const createNote = vi.fn();
    const { wrapper } = await mountWithContent('见 [[notes/缺笔记]]');
    await wrapper.setProps({ createNote });
    await flushPromises();
    await wrapper.find('[data-kp-link]').trigger('click');
    expect(createNote).toHaveBeenCalledWith('缺笔记.md');
  });
});

  it('FR-SEARCH-30/31：Ctrl/Cmd+F 打开查找、Ctrl/Cmd+H 打开替换（含替换输入框）', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="find-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="find-replacement"]').exists()).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="find-replacement"]').exists()).toBe(true);
    wrapper.unmount();
  });

describe('EditorView：查找面板焦点的归还（10.3）与阅读态附件解析（E1）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mRead.mockResolvedValue(note('a.md', '原始'));
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
  });

  it('Esc 关闭查找面板后把焦点交还编辑器（不是聚焦不可聚焦的宿主 div）', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    await wrapper.find('[data-testid="find-toggle"]').trigger('click');
    const input = wrapper.get('[data-testid="find-query"]');
    await input.setValue('foo');
    await input.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[data-testid="find-panel"]').exists()).toBe(false);
    expect(hoisted.adapter.focusEditor).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('关闭按钮同样把焦点交还编辑器', async () => {
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    await wrapper.find('[data-testid="find-toggle"]').trigger('click');
    await wrapper.find('[data-testid="find-close"]').trigger('click');
    await flushPromises();
    expect(hoisted.adapter.focusEditor).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('resolveAsset 透传给 MarkdownView（本地图片由布局层注入解析器，FR-EDITOR-43）', async () => {
    const resolveAsset = vi.fn((src: string): string | null => (src ? `asset://${src}` : null));
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(EditorView, { props: { resolveAsset }, global: { plugins: [pinia] } });
    await flushPromises();
    mRead.mockResolvedValue(note('a.md', '![图](x.png)'));
    await useEditorStore().openNote('a.md');
    await flushPromises();
    expect(wrapper.findComponent(MarkdownView).exists(), '纯编辑态不挂载预览').toBe(false);
    await wrapper.find('[data-testid="mode-split"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.findComponent(MarkdownView).exists()).toBe(true));
    const markdown = wrapper.findComponent(MarkdownView);
    expect(markdown.exists()).toBe(true);
    expect(markdown.props('resolveAsset')).toBe(resolveAsset);
    wrapper.unmount();
  });
});

/**
 * AC-LINK-05 / FR-LINK-03/04：编辑器里的**锚点失效视觉警示**与跳转。
 * - 警示条列出当前笔记的 anchor-missing 出链（行号 / 目标 / 锚点），点击定位到来源行；
 * - 切换笔记、保存完成、索引完成后刷新；
 * - 阅读态点击锚点失效链接仍跳到目标笔记顶部（reveal(target, 1)），不报错。
 */
describe('EditorView：锚点失效警示（AC-LINK-05 / FR-LINK-03/04）', () => {
  async function mountWithNote(content: string) {
    const { wrapper, store } = await mountView();
    mRead.mockResolvedValue(note('a.md', content));
    await store.openNote('a.md');
    await flushPromises();
    return { wrapper, store };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mRead.mockResolvedValue(note('a.md', '原始'));
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
    eventsHoisted.indexCompleted.length = 0;
    eventsHoisted.fsModified.length = 0;
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockReset().mockResolvedValue([]);
    hoisted.adapter.revealLine.mockClear();
  });

  it('列出 anchor-missing 出链（行号/目标/锚点），点击定位到来源行；普通/悬空链接不进警示', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockResolvedValue([
      { targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true, linkKind: 'wikilink', line: 2, col: 1 },
      { targetRef: 'B', anchor: '存在', status: 'resolved', dstRelPath: 'B.md', anchorMissing: false, linkKind: 'wikilink', line: 2, col: 20 },
      { targetRef: 'B', status: 'resolved', dstRelPath: 'B.md', linkKind: 'wikilink', line: 3, col: 1, anchorMissing: false },
      { targetRef: '缺', status: 'dangling', anchor: '标题', linkKind: 'wikilink', line: 4, col: 1, anchorMissing: false },
    ]);
    const { wrapper } = await mountWithNote('第一行\n见 [[B#已删除]] 与 [[B#存在]]\n[[B]]\n[[缺#标题]]\n');
    expect(linkOutgoing).toHaveBeenCalledWith('a.md');
    const box = wrapper.find('[data-testid="link-warnings"]');
    expect(box.exists()).toBe(true);
    expect(wrapper.get('[data-testid="link-warnings-title"]').text()).toContain('锚点失效警示（1）');
    const items = wrapper.findAll('[data-testid="link-warning-item"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.text()).toContain('第 2 行');
    expect(items[0]?.text()).toContain('[[B#已删除]]');
    await items[0]!.trigger('click');
    await flushPromises();
    expect(hoisted.adapter.revealLine).toHaveBeenCalledWith(2, undefined);
  });

  it('没有锚点失效出链时不渲染警示条（不空壳、也不误报）', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockResolvedValue([
      { targetRef: 'B', anchor: '存在', status: 'resolved', dstRelPath: 'B.md', anchorMissing: false, linkKind: 'wikilink', line: 1, col: 1 },
    ]);
    const { wrapper } = await mountWithNote('见 [[B#存在]]\n');
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(false);
  });

  it('切换笔记后重新查询并更新警示（旧笔记的警示消失）', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockImplementation(async (relPath: string) =>
      relPath === 'a.md'
        ? [{ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true, linkKind: 'wikilink', line: 1, col: 1 }]
        : [],
    );
    const { wrapper, store } = await mountWithNote('见 [[B#已删除]]\n');
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(true);
    mRead.mockResolvedValue(note('c.md', '没有锚点链接\n'));
    await store.openNote('c.md');
    await flushPromises();
    expect(linkOutgoing).toHaveBeenCalledWith('c.md');
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(false);
  });

  it('索引完成后重新查询：标题被修复后警示自动退掉', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    const missing = [{ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true, linkKind: 'wikilink', line: 1, col: 1 }];
    vi.mocked(linkOutgoing).mockResolvedValueOnce(missing).mockResolvedValue([]);
    const { wrapper } = await mountWithNote('见 [[B#已删除]]\n');
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(true);
    expect(eventsHoisted.indexCompleted.length).toBeGreaterThan(0);
    for (const handler of eventsHoisted.indexCompleted) handler();
    await flushPromises();
    expect(vi.mocked(linkOutgoing).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(false);
  });

  it('保存完成后重新查询（mtime/保存态变化触发，不依赖索引事件）', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    const missing = [{ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true, linkKind: 'wikilink', line: 1, col: 1 }];
    vi.mocked(linkOutgoing).mockResolvedValueOnce(missing).mockResolvedValue([]);
    const { wrapper, store } = await mountWithNote('见 [[B#已删除]]\n');
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(true);
    const before = vi.mocked(linkOutgoing).mock.calls.length;
    store.updateContent('a.md', '改过的内容 [[B#已删除]]\n');
    await store.save('a.md');
    await flushPromises();
    expect(mWrite).toHaveBeenCalled();
    expect(vi.mocked(linkOutgoing).mock.calls.length).toBeGreaterThan(before);
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(false);
  });

  it('阅读态：kp-link--anchor-missing 可见；Ctrl+点击跳到目标顶部（reveal(target,1)），不报错', async () => {
    const { linkOutgoing } = await import('@core/ipc/linkCommands');
    vi.mocked(linkOutgoing).mockResolvedValue([
      { targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true, linkKind: 'wikilink', line: 1, col: 1 },
    ]);
    mRead.mockReset().mockImplementation(async (relPath: string) =>
      relPath === 'B.md' ? note('B.md', '# B\n\n正文\n') : note('a.md', '见 [[B#已删除]]\n'),
    );
    const { wrapper, store } = await mountView();
    await store.openNote('a.md');
    await flushPromises();
    await wrapper.find('[data-testid="mode-read"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="link-warnings"]').exists()).toBe(true);
    const link = wrapper.find('[data-kp-link]');
    expect(link.classes()).toContain('kp-link--anchor-missing');
    expect(link.classes()).not.toContain('kp-link--dangling');
    hoisted.adapter.revealLine.mockClear();
    await link.trigger('click', { ctrlKey: true });
    await flushPromises();
    expect(mRead).toHaveBeenCalledWith('B.md');
    expect(store.activeRelPath).toBe('B.md');
    expect(store.openError).toBeNull();
    expect(wrapper.find('[data-testid="open-error"]').exists()).toBe(false);
    // 落到目标顶部第 1 行（当前 reveal(target, 1) 即顶部）
    expect(hoisted.adapter.revealLine).toHaveBeenCalledWith(1, undefined);
  });
});