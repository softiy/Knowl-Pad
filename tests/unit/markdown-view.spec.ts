import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MarkdownView（阅读态）：扩展语法的渲染落地 + **点击语义**（FR-EDITOR-25/27、FR-TAG-05）。
 *
 * 链接状态来自 `link_outgoing`（索引阶段的裁决），因此这里把它整体替身：
 * "什么算悬空"由索引决定，本组件只负责**打标 + 按标分发点击**。
 */
const hoisted = vi.hoisted(() => ({ outgoing: vi.fn() }));
vi.mock('@core/ipc/linkCommands', () => ({ linkOutgoing: hoisted.outgoing }));

/** AC-LINK-05：索引完成后阅读态要重新打标；这里捕获事件 handler 供用例手动触发。 */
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

/** 远程图片占位符的"打开"必须走系统浏览器（E2 / SEC-08）：替身掉 IPC 封装，断言调用。 */
const external = vi.hoisted(() => ({ openExternal: vi.fn() }));
vi.mock('@core/ipc/externalCommands', () => ({ openExternal: external.openExternal }));
const attachments = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@core/ipc/attachCommands', () => ({ attachmentOpen: attachments.open }));

import { MarkdownView } from '@features/editor';
import type { OutgoingLink } from '@core/ipc/linkCommands';

beforeEach(() => {
  external.openExternal.mockReset().mockResolvedValue(undefined);
  attachments.open.mockReset().mockResolvedValue(undefined);
});

function link(over: Partial<OutgoingLink> & { targetRef: string; status: string }): OutgoingLink {
  return { linkKind: 'wikilink', line: 1, col: 1, dstRelPath: null, anchorMissing: false, ...over };
}

async function mountWith(source: string, relPath = 'a.md') {
  const wrapper = mount(MarkdownView, { props: { source, relPath } });
  await flushPromises();
  return wrapper;
}

describe('MarkdownView（阅读态）：渲染扩展语法', () => {
  beforeEach(() => hoisted.outgoing.mockReset().mockResolvedValue([]));

  it('渲染净化后的 HTML', () => {
    const wrapper = mount(MarkdownView, { props: { source: '# 标题\n\n正文' } });
    expect(wrapper.html()).toContain('<h1>标题</h1>');
    expect(wrapper.find('[data-kp-sanitized="true"]').exists()).toBe(true);
  });

  it('危险内容不进入 DOM（AC-EDITOR-01）', () => {
    const wrapper = mount(MarkdownView, {
      props: { source: '<script>alert(1)</script><img src=x onerror=alert(2)>' },
    });
    expect(wrapper.html()).not.toMatch(/script/i);
    expect(wrapper.html()).not.toMatch(/onerror/i);
  });

  it('wikilink 渲染成可点击节点（data-kp-link 保留到 DOM）', async () => {
    const wrapper = await mountWith('见 [[笔记A]]');
    const el = wrapper.find('[data-kp-link]');
    expect(el.exists()).toBe(true);
    expect(el.attributes('data-kp-link')).toBe('笔记A');
  });

  it('标签渲染成可点击节点（data-kp-tag 保留到 DOM）', async () => {
    const wrapper = await mountWith('这是 #项目/alpha');
    expect(wrapper.find('[data-kp-tag]').attributes('data-kp-tag')).toBe('项目/alpha');
  });

  it('点击远程图片占位符 ⇒ 交给系统浏览器打开（E2：应用内不加载，SEC-08）', async () => {
    const wrapper = mount(MarkdownView, { props: { source: '![x](https://evil.example/a.png)' } });
    const placeholder = wrapper.find('[data-kp-remote-src]');
    expect(placeholder.exists()).toBe(true);
    await placeholder.trigger('click');
    // 打开动作直接走 core/ipc（组件内），emit 保留供上层/测试观测
    expect(external.openExternal).toHaveBeenCalledWith('https://evil.example/a.png');
    expect(wrapper.emitted('remoteImage')?.[0]).toEqual(['https://evil.example/a.png']);
    expect(wrapper.html()).not.toContain('<img');
  });

  it('AC-ATTACH-03 应用层零网络：渲染占位与点击只走 open_external，不调用 fetch/XHR/sendBeacon', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('测试网络探针：不应被调用')));
    const xhrSpy = vi.fn();
    const oldXhr = globalThis.XMLHttpRequest;
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    vi.stubGlobal('navigator', { ...navigator, sendBeacon: vi.fn() });
    try {
      const w = mount(MarkdownView, { props: { source: '![x](https://tracker.example.com/pixel.png) ![](//cdn.example.com/b.png)' } });
      await flushPromises();
      expect(w.text()).toContain('tracker.example.com');
      expect(w.text()).toContain('cdn.example.com');
      expect(w.findAll('img').length).toBe(0);
      await w.findAll('[data-kp-remote-src]')[0]!.trigger('click');
      await flushPromises();
      expect(fetchSpy).not.toHaveBeenCalled(); expect(xhrSpy).not.toHaveBeenCalled();
      expect(external.openExternal).toHaveBeenCalledWith('https://tracker.example.com/pixel.png');
    } finally {
      vi.unstubAllGlobals(); globalThis.XMLHttpRequest = oldXhr;
    }
  });

  it('openExternal 失败 ⇒ console.warn 可见降级，不产生未处理拒绝（R-15）', async () => {
    external.openExternal.mockRejectedValueOnce({ code: 'E_PATH_ESCAPE_DENY', message: '不允许的链接' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wrapper = mount(MarkdownView, { props: { source: '![x](https://evil.example/a.png)' } });
      await wrapper.find('[data-kp-remote-src]').trigger('click');
      await flushPromises();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('不允许的链接');
    } finally {
      warn.mockRestore();
    }
  });

  it('回车键同样触发占位符动作（键盘可达）', async () => {
    const wrapper = mount(MarkdownView, { props: { source: '![x](https://evil.example/a.png)' } });
    await wrapper.find('[data-kp-remote-src]').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('remoteImage')).toHaveLength(1);
    expect(external.openExternal).toHaveBeenCalledWith('https://evil.example/a.png');
  });

  it('resolveAsset 生效（本地附件）', () => {
    const wrapper = mount(MarkdownView, {
      props: { source: '![图](a.png)', resolveAsset: (src: string) => `asset://v/${src}` },
    });
    expect(wrapper.html()).toContain('src="asset://v/a.png"');
    expect(wrapper.html()).toContain('referrerpolicy="no-referrer"');
  });
});


describe('SEC-07 普通 Markdown 链接：WebView 内不导航', () => {
  beforeEach(() => hoisted.outgoing.mockReset().mockResolvedValue([]));

  it('https / mailto 阻止默认导航，改走受信 open_external', async () => {
    const wrapper = await mountWith('[站点](https://example.com/a) [信](mailto:a@b.example)');
    const anchors = wrapper.findAll('a[href]');
    expect(anchors).toHaveLength(2);
    const first = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchors[0]!.element.dispatchEvent(first);
    const second = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchors[1]!.element.dispatchEvent(second);
    expect(first.defaultPrevented).toBe(true);
    expect(second.defaultPrevented).toBe(true);
    expect(external.openExternal.mock.calls.map((c) => c[0])).toEqual([
      'https://example.com/a', 'mailto:a@b.example',
    ]);
  });

  it('相对链接默认阻止（防把应用导航走），页内 #锚点保持默认', async () => {
    const wrapper = await mountWith('[本地](notes/a.md) [本节](#heading)');
    const anchors = wrapper.findAll('a[href]');
    const local = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchors[0]!.element.dispatchEvent(local);
    const hash = new MouseEvent('click', { bubbles: true, cancelable: true });
    anchors[1]!.element.dispatchEvent(hash);
    expect(local.defaultPrevented).toBe(true);
    expect(hash.defaultPrevented).toBe(false);
    expect(external.openExternal).not.toHaveBeenCalled();
  });
});

describe('MarkdownView：链接状态与点击语义（FR-EDITOR-25 / FR-EDITOR-27）', () => {
  beforeEach(() => hoisted.outgoing.mockReset().mockResolvedValue([]));

  it('悬空链接被打上 kp-link--dangling（视觉区分）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '缺笔记', status: 'dangling' })]);
    const wrapper = await mountWith('见 [[缺笔记]]');
    expect(hoisted.outgoing).toHaveBeenCalledWith('a.md');
    expect(wrapper.find('[data-kp-link]').classes()).toContain('kp-link--dangling');
  });

  it('已裁决的链接**不带**悬空类；同页两个链接各自判定', async () => {
    hoisted.outgoing.mockResolvedValue([
      link({ targetRef: '有的', status: 'resolved', dstRelPath: '有的.md' }),
      link({ targetRef: '没有的', status: 'dangling' }),
    ]);
    const wrapper = await mountWith('[[有的]] 与 [[没有的]]');
    const els = wrapper.findAll('[data-kp-link]');
    expect(els[0]?.classes()).not.toContain('kp-link--dangling');
    expect(els[1]?.classes()).toContain('kp-link--dangling');
  });

  it('没有 relPath 时不查索引（链接保持中性样式，不冒充悬空）', async () => {
    const wrapper = mount(MarkdownView, { props: { source: '[[x]]' } });
    await flushPromises();
    expect(hoisted.outgoing).not.toHaveBeenCalled();
    expect(wrapper.find('[data-kp-link]').classes()).not.toContain('kp-link--dangling');
  });

  it('Ctrl+点击已裁决链接 ⇒ emit link，且 target 换成真实 relPath（D2/10.7）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '有的', status: 'resolved', dstRelPath: 'notes/有的.md' })]);
    const wrapper = await mountWith('[[有的]]');
    await wrapper.find('[data-kp-link]').trigger('click', { ctrlKey: true });
    // 事件是**两段载荷**：目标/形态/悬空态 + 原始鼠标事件（要读修饰键）—— 第二条只用 toBeInstanceOf 粗验
    const [payload, mouseEvent] = wrapper.emitted('link')?.[0] ?? [];
    // 显示目标是 '有的'，但上层（note_read/openNoteInNewTab）只认识 relPath：必须换掉载荷
    expect(payload).toEqual({ target: 'notes/有的.md', kind: 'link', dangling: false });
    expect(mouseEvent).toBeInstanceOf(MouseEvent);
  });

  it('带别名的 wikilink：显示别名不变，点击仍用目标 relPath（[[B|别名]]）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: 'B', status: 'resolved', dstRelPath: 'dir/B.md' })]);
    const wrapper = await mountWith('见 [[B|蓝色别名]]');
    const el = wrapper.find('[data-kp-link]');
    expect(el.text()).toBe('蓝色别名');
    expect(el.attributes('data-kp-link')).toBe('B');
    await el.trigger('click', { ctrlKey: true });
    expect(wrapper.emitted('link')?.[0]?.[0]).toEqual({ target: 'dir/B.md', kind: 'link', dangling: false });
  });

  it('Ctrl/Cmd+Alt+点击 ⇒ 同一 payload（新标签分支由布局层读事件判定），target 已是 relPath', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '有的', status: 'resolved', dstRelPath: 'notes/有的.md' })]);
    const wrapper = await mountWith('[[有的]]');
    await wrapper.find('[data-kp-link]').trigger('click', { ctrlKey: true, altKey: true });
    const [payload, mouseEvent] = wrapper.emitted('link')?.[0] ?? [];
    expect(payload).toEqual({ target: 'notes/有的.md', kind: 'link', dangling: false });
    expect(mouseEvent).toBeInstanceOf(MouseEvent);
    expect((mouseEvent as MouseEvent).altKey).toBe(true);
  });

  it('Ctrl+点击**歧义**链接仍发原显示目标（不猜路径）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '重名', status: 'ambiguous', dstRelPath: 'a/重名.md' })]);
    const wrapper = await mountWith('[[重名]]');
    await wrapper.find('[data-kp-link]').trigger('click', { ctrlKey: true });
    expect(wrapper.emitted('link')?.[0]?.[0]).toEqual({ target: '重名', kind: 'link', dangling: false });
  });

  it('普通点击已裁决链接 ⇒ **不动作**（避免阅读时误跳）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '有的', status: 'resolved', dstRelPath: '有的.md' })]);
    const wrapper = await mountWith('[[有的]]');
    await wrapper.find('[data-kp-link]').trigger('click');
    expect(wrapper.emitted('link')).toBeUndefined();
  });

  it('普通点击**悬空**链接 ⇒ emit link 且 dangling=true（交给上层走创建，FR-EDITOR-27）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: '缺笔记', status: 'dangling' })]);
    const wrapper = await mountWith('[[缺笔记]]');
    await wrapper.find('[data-kp-link]').trigger('click');
    const [payload] = wrapper.emitted('link')?.[0] ?? [];
    expect(payload).toEqual({ target: '缺笔记', kind: 'link', dangling: true });
  });

  it('点击标签 ⇒ emit tag（FR-TAG-05；不带修饰键也响应，标签不是"跳转"）', async () => {
    const wrapper = await mountWith('这是 #项目/alpha');
    await wrapper.find('[data-kp-tag]').trigger('click');
    expect(wrapper.emitted('tag')?.[0]).toEqual(['项目/alpha']);
  });

  it('非图片嵌入 `![[x]]` 的点击仍与普通链接同路（kind=embed）', async () => {
    hoisted.outgoing.mockResolvedValue([link({ targetRef: 'x', status: 'dangling', linkKind: 'embed' })]);
    const wrapper = await mountWith('![[x]]');
    await wrapper.find('[data-kp-link]').trigger('click');
    const [payload] = wrapper.emitted('link')?.[0] ?? [];
    expect(payload).toEqual({ target: 'x', kind: 'embed', dangling: true });
  });

  it('M6：图片嵌入 ![[图片.png]] 经 resolveAsset 成真实 img，点击开大图/可缩放，不再发 link', async () => {
    const wrapper = mount(MarkdownView, { props: { source: '![[图片.png]]', resolveAsset: () => 'http://asset.localhost/pic.png' } });
    await flushPromises();
    const img = wrapper.find('img.kp-embed-image');
    expect(img.exists()).toBe(true);
    expect(img.attributes('src')).toBe('http://asset.localhost/pic.png');
    await img.trigger('click');
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(true);
    expect(wrapper.emitted('link')).toBeUndefined();
    await wrapper.find('[data-testid="image-zoom-in"]').trigger('click');
    expect((wrapper.find('[data-testid="image-lightbox"] img').element as HTMLImageElement).style.transform).toContain('1.25');
    await wrapper.find('[data-testid="image-close"]').trigger('click');
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(false);
  });

  it('M6：PDF 嵌入入口点击 → attachment_open(relPath)，不是打开远程链接', async () => {
    const wrapper = await mountWith('![[docs/manual.pdf|手册]]');
    const pdf = wrapper.find('[data-kp-embed-pdf]');
    expect(pdf.exists()).toBe(true);
    await pdf.trigger('click');
    expect(attachments.open).toHaveBeenCalledWith('docs/manual.pdf');
    expect(external.openExternal).not.toHaveBeenCalled();
  });

  it('FR-ATTACH-07：嵌套笔记里的相对 PDF 嵌入按当前笔记目录解析成 Vault 相对路径再打开', async () => {
    const wrapper = await mountWith('![[../assets/manual.pdf]]', 'notes/sub/a.md');
    await wrapper.find('[data-kp-embed-pdf]').trigger('click');
    expect(attachments.open).toHaveBeenCalledWith('notes/assets/manual.pdf');
  });
});

/**
 * AC-LINK-05 / FR-LINK-03/04：锚点失效的阅读态表现。
 * 链接仍是 resolved（不标悬空、不触发创建），只多 kp-link--anchor-missing 视觉警示；
 * 点击照常跳到目标真实 relPath（上层用 editor.reveal(target, 1) 落顶部，不报错）。
 */
describe('MarkdownView：锚点失效警示（AC-LINK-05 / FR-LINK-03/04）', () => {
  beforeEach(() => hoisted.outgoing.mockReset().mockResolvedValue([]));

  it('同目标不同锚点分别判定：缺失的标 kp-link--anchor-missing，存在的保持正常', async () => {
    hoisted.outgoing.mockResolvedValue([
      link({ targetRef: 'B', anchor: '存在', status: 'resolved', dstRelPath: 'notes/B.md' }),
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'notes/B.md', anchorMissing: true }),
    ]);
    const wrapper = await mountWith('见 [[B#存在]] 与 [[B#已删除]]');
    expect(hoisted.outgoing).toHaveBeenCalledWith('a.md');
    const els = wrapper.findAll('[data-kp-link]');
    expect(els).toHaveLength(2);
    expect(els[0]?.classes()).not.toContain('kp-link--anchor-missing');
    expect(els[0]?.classes()).not.toContain('kp-link--dangling');
    expect(els[1]?.classes()).toContain('kp-link--anchor-missing');
    // 仍是可跳的 resolved，不是悬空
    expect(els[1]?.classes()).not.toContain('kp-link--dangling');
  });

  it('Ctrl+点击锚点失效链接仍发真实 relPath（dangling=false），上层 reveal(target, 1) 落目标顶部', async () => {
    hoisted.outgoing.mockResolvedValue([
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'notes/B.md', anchorMissing: true }),
    ]);
    const wrapper = await mountWith('见 [[B#已删除]]');
    const el = wrapper.find('[data-kp-link]');
    expect(el.attributes('data-kp-anchor')).toBe('已删除');
    await el.trigger('click', { ctrlKey: true });
    expect(wrapper.emitted('link')?.[0]?.[0]).toEqual({ target: 'notes/B.md', kind: 'link', dangling: false });
  });

  it('普通点击锚点失效链接不会被当成悬空而触发创建', async () => {
    hoisted.outgoing.mockResolvedValue([
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'notes/B.md', anchorMissing: true }),
    ]);
    const wrapper = await mountWith('见 [[B#已删除]]');
    await wrapper.find('[data-kp-link]').trigger('click');
    expect(wrapper.emitted('link')).toBeUndefined();
  });

  it('索引完成后重新查询出链：标题被删后阅读态链接自动获得 kp-link--anchor-missing（AC-LINK-05）', async () => {
    hoisted.outgoing
      .mockResolvedValueOnce([link({ targetRef: 'B', anchor: '标题', status: 'resolved', dstRelPath: 'B.md' })])
      .mockResolvedValue([
        link({ targetRef: 'B', anchor: '标题', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true }),
      ]);
    eventsHoisted.indexCompleted.length = 0;
    eventsHoisted.fsModified.length = 0;
    const wrapper = await mountWith('见 [[B#标题]]');
    const el = () => wrapper.find('[data-kp-link]');
    expect(el().classes()).not.toContain('kp-link--anchor-missing');
    expect(eventsHoisted.indexCompleted.length).toBeGreaterThan(0);
    for (const handler of eventsHoisted.indexCompleted) handler();
    await flushPromises();
    expect(hoisted.outgoing.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(el().classes()).toContain('kp-link--anchor-missing');
    expect(el().classes()).not.toContain('kp-link--dangling');
  });
});