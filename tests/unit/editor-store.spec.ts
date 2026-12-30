import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@core/ipc/commands', () => ({
  noteRead: vi.fn(),
  noteWrite: vi.fn(),
  preferenceGet: vi.fn(async () => ({ values: {} })),
  preferenceSet: vi.fn(async () => undefined),
}));

import { noteRead, noteWrite, preferenceGet, preferenceSet } from '@core/ipc/commands';
import { flushPreferences, pendingPreferenceCount } from '@core/ipc/preferences';
import {
  AUTOSAVE_DEFAULT_MS,
  AUTOSAVE_MAX_MS,
  AUTOSAVE_MIN_MS,
  PREF_AUTOSAVE_DELAY_MS,
  useEditorStore,
} from '@features/editor';

const mRead = vi.mocked(noteRead);
const mWrite = vi.mocked(noteWrite);
const mPrefGet = vi.mocked(preferenceGet);
const mPrefSet = vi.mocked(preferenceSet);

function note(content: string, mtimeMs = 100) {
  return { relPath: 'a.md', content, mtimeMs, sizeBytes: content.length };
}

describe('useEditorStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.useFakeTimers();
    mRead.mockResolvedValue(note('原始内容'));
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
  });
  afterEach(() => vi.useRealTimers());

  it('打开笔记：读盘一次，重复打开只激活不重读', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    await store.openNote('a.md');
    expect(mRead).toHaveBeenCalledTimes(1);
    expect(store.buffers).toHaveLength(1);
    expect(store.activeRelPath).toBe('a.md');
    expect(store.isDirty('a.md')).toBe(false);
  });

  it('AC-EDITOR-02：输入期间不写盘，停止 1 秒后才写一次', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '改了一');
    store.updateContent('a.md', '改了二');
    expect(store.isDirty('a.md')).toBe(true);
    expect(mWrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEFAULT_MS - 10);
    expect(mWrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledWith('a.md', '改了二', 100);
    expect(store.isDirty('a.md')).toBe(false);
  });

  it('FR-EDITOR-31：立即保存会清掉防抖队列（只写一次）', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '内容');
    await store.save('a.md');
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEFAULT_MS * 3);
    expect(mWrite).toHaveBeenCalledTimes(1);
  });

  it('未变脏时保存是幂等的', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    await store.save('a.md');
    expect(mWrite).not.toHaveBeenCalled();
  });

  it('7.5：force 保存即使内容未变也写盘，写失败的错误进入 buffer.error', async () => {
    // 真机根因：打开笔记后外部删除它，再执行「保存当前笔记」；未改过的缓冲区被幂等短路，
    // note_write 根本没被调用 ⇒ 「文件不存在」浮不出来，命令面板误以为成功而关闭。
    const store = useEditorStore();
    await store.openNote('a.md');
    expect(store.isDirty('a.md')).toBe(false);
    mWrite.mockRejectedValueOnce({ code: 'E_NOTE_NOT_FOUND', message: '文件不存在：a.md' });
    await store.save('a.md', { force: true });
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledWith('a.md', '原始内容', 100);
    const buffer = store.buffers[0];
    expect(buffer.error).toBe('文件不存在：a.md');
    expect(buffer.saving).toBe(false);
  });

  it('AC-REL-04：E_IO_FAILURE 保存失败保留编辑内容与脏标记，用户重试可保存', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '磁盘满时也要保住的内容');
    const message = '请确认磁盘空间充足、文件未被占用，然后重试';
    mWrite.mockRejectedValueOnce({ code: 'E_IO_FAILURE', message });
    await store.save('a.md');
    const buffer = store.buffers[0];
    expect(buffer.content).toBe('磁盘满时也要保住的内容');
    expect(buffer.savedContent).toBe('原始内容');
    expect(store.isDirty('a.md')).toBe(true);
    expect(buffer.error).toBe(message);
    expect(buffer.saving).toBe(false);
    await store.save('a.md');
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(store.isDirty('a.md')).toBe(false);
    expect(store.buffers[0].error).toBeNull();
  });

  it('FR-EDITOR-34：写冲突进入冲突态，三选项均可处理', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '我的版本');
    mWrite.mockRejectedValueOnce({ code: 'E_WRITE_CONFLICT', message: '文件已被外部修改' });
    await store.save('a.md');
    const buffer = store.buffers[0];
    expect(buffer.conflict).toBe(true);
    expect(buffer.error).toBe('文件已被外部修改');

    mRead.mockResolvedValueOnce(note('外部版本', 300));
    await store.resolveConflict('a.md', 'loadExternal');
    expect(buffer.content).toBe('外部版本');
    expect(buffer.conflict).toBe(false);
    expect(store.isDirty('a.md')).toBe(false);

    store.updateContent('a.md', '我的修订');
    mRead.mockResolvedValueOnce(note('外部又改了', 400));
    await store.resolveConflict('a.md', 'keepMine');
    // AC-EDITOR-03：keepMine 覆盖前必须让后端先备份磁盘原文件（backupExisting 第 4 参）。
    expect(mWrite).toHaveBeenLastCalledWith('a.md', '我的修订', 400, true);

    mRead.mockResolvedValueOnce(note('外部\n公共', 500));
    buffer.content = '我的\n公共';
    await store.resolveConflict('a.md', 'viewDiff');
    expect(buffer.diff?.some((l) => l.type === 'removed' && l.text === '外部')).toBe(true);
    expect(buffer.diff?.some((l) => l.type === 'added' && l.text === '我的')).toBe(true);
    expect(buffer.diff?.some((l) => l.type === 'same' && l.text === '公共')).toBe(true);
  });

  it('AC-FILE-05：跟随重命名保留未保存内容，并写到新路径', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '未保存的编辑');
    store.followRename('a.md', 'dir/b.md');
    expect(store.buffers[0].relPath).toBe('dir/b.md');
    expect(store.activeRelPath).toBe('dir/b.md');
    expect(store.buffers[0].content).toBe('未保存的编辑');
    expect(store.isDirty('dir/b.md')).toBe(true);
    await store.save('dir/b.md');
    // B1 回归：重命名后基线未知，**必须发 undefined**（Rust 侧 None = 不做基线检测）；
    // 发 -1 会与 epoch 毫秒比较而永远判为写冲突。
    expect(mWrite).toHaveBeenLastCalledWith('dir/b.md', '未保存的编辑', undefined);
  });

  it('FR-EDITOR-35：标签重排（越界索引忽略）', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    await store.openNote('b.md');
    await store.openNote('c.md');
    store.reorderTab(0, 2);
    expect(store.buffers.map((b) => b.relPath)).toEqual(['b.md', 'c.md', 'a.md']);
    store.reorderTab(2, 0);
    expect(store.buffers.map((b) => b.relPath)).toEqual(['a.md', 'b.md', 'c.md']);
    store.reorderTab(0, 9);
    expect(store.buffers.map((b) => b.relPath)).toEqual(['a.md', 'b.md', 'c.md']);
  });

  it('FR-EDITOR-35：关闭其他 / 关闭右侧，并清理其自动保存定时器', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    await store.openNote('b.md');
    await store.openNote('c.md');
    store.updateContent('b.md', 'B2');
    store.updateContent('c.md', 'C2');
    expect(store.dirtyAmong(['b.md', 'c.md'])).toEqual(['b.md', 'c.md']);

    store.closeToTheRight('a.md');
    expect(store.buffers.map((x) => x.relPath)).toEqual(['a.md']);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEFAULT_MS * 3);
    expect(mWrite).not.toHaveBeenCalled();

    await store.openNote('b.md');
    store.closeOthers('b.md');
    expect(store.buffers.map((x) => x.relPath)).toEqual(['b.md']);
    expect(store.activeRelPath).toBe('b.md');
  });
  it('防抖时长夹取在 0.5–5 秒（FR-EDITOR-30），并持久化到全局偏好（DEBT-30）', async () => {
    const store = useEditorStore();
    store.setAutosaveDelay(100);
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_MIN_MS);
    store.setAutosaveDelay(9999);
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_MAX_MS);
    store.setAutosaveDelay(2000);
    expect(store.autosaveDelayMs).toBe(2000);

    // 三次修改在同一个防抖窗口里 ⇒ 只提交一次，且值是**最后一次夹取后**的结果
    expect(pendingPreferenceCount()).toBe(1);
    await flushPreferences();
    expect(mPrefSet).toHaveBeenCalledTimes(1);
    expect(mPrefSet).toHaveBeenCalledWith({ [PREF_AUTOSAVE_DELAY_MS]: 2000 });
    expect(mPrefGet).not.toHaveBeenCalled(); // 写入不经过读取路径
  });

  it('loadAutosaveDelay 从偏好恢复时长，非法值退回默认（DEBT-30）', async () => {
    const store = useEditorStore();
    mPrefGet.mockResolvedValue({ values: { [PREF_AUTOSAVE_DELAY_MS]: 2000 } });
    await store.loadAutosaveDelay();
    expect(store.autosaveDelayMs).toBe(2000);

    // 越界值按 FR-EDITOR-30 夹取（库里可能存着旧版本/手改的值）
    mPrefGet.mockResolvedValue({ values: { [PREF_AUTOSAVE_DELAY_MS]: 99 } });
    await store.loadAutosaveDelay();
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_MIN_MS);

    // 非数字 ⇒ 保持默认，不抛异常（非关键设置，不打断编辑器启动）
    mPrefGet.mockResolvedValue({ values: { [PREF_AUTOSAVE_DELAY_MS]: 'abc' } });
    await store.loadAutosaveDelay();
    expect(store.autosaveDelayMs).toBe(AUTOSAVE_DEFAULT_MS);
  });

  it('关闭标签会取消待执行的自动保存', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '内容');
    store.closeNote('a.md');
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEFAULT_MS * 3);
    expect(mWrite).not.toHaveBeenCalled();
    expect(store.buffers).toHaveLength(0);
    expect(store.activeRelPath).toBeNull();
  });

  it('closeUnder：按子树关闭标签（删除文件夹时用）', async () => {
    const store = useEditorStore();
    mRead.mockResolvedValue(note('x'));
    await store.openNote('dir/a.md');
    await store.openNote('dir/sub/b.md');
    await store.openNote('other.md');
    expect(store.closeUnder('dir')).toBe(2);
    expect(store.buffers.map((b) => b.relPath)).toEqual(['other.md']);
  });
  it('saveAll 保存所有脏缓冲区', async () => {
    const store = useEditorStore();
    mRead.mockResolvedValueOnce(note('x'));
    await store.openNote('a.md');
    mRead.mockResolvedValueOnce(note('y'));
    await store.openNote('b.md');
    store.updateContent('a.md', 'A2');
    store.updateContent('b.md', 'B2');
    await store.saveAll();
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(store.hasUnsaved()).toBe(false);
  });
});

describe('AC-EDITOR-03：keepMine 覆盖前备份（P1-06）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mRead.mockResolvedValue(note('磁盘外部版本', 400));
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 500 });
  });

  it('keepMine 保存时带 backupExisting=true；成功后恢复普通 3 参保存', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '我的版本');
    await store.resolveConflict('a.md', 'keepMine');
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledWith('a.md', '我的版本', 400, true);
    expect(store.buffers[0].error).toBeNull();
    expect(store.isDirty('a.md')).toBe(false);

    // 覆盖成功后不再处于「待备份」流程：后续普通保存保持旧调用形状（不产生多余备份）。
    store.updateContent('a.md', '后续编辑');
    await store.save('a.md');
    expect(mWrite).toHaveBeenLastCalledWith('a.md', '后续编辑', 500);
  });

  it('备份失败：拒绝覆盖的错误可见、编辑内容保留；后续普通保存仍带备份重试，不静默裸覆盖', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '我的版本');
    mWrite.mockRejectedValueOnce({
      code: 'E_IO_FAILURE',
      message: '覆盖前备份原文件失败，已取消本次覆盖（你的编辑仍保留在编辑器中）',
    });
    await store.resolveConflict('a.md', 'keepMine');

    const buffer = store.buffers[0];
    expect(mWrite).toHaveBeenLastCalledWith('a.md', '我的版本', 400, true);
    expect(buffer.error).toContain('覆盖前备份原文件失败');
    expect(buffer.content).toBe('我的版本');
    expect(buffer.savedContent).toBe('磁盘外部版本');
    expect(store.isDirty('a.md')).toBe(true);
    expect(store.hasUnsaved()).toBe(true);

    // 关键防回退：用户随后手动保存/关窗刷盘时，必须继续带 backupExisting=true，
    // 否则会在没有备份的情况下覆盖外部版本。
    mWrite.mockResolvedValueOnce({ relPath: 'a.md', newMtime: 600 });
    await store.save('a.md');
    expect(mWrite).toHaveBeenLastCalledWith('a.md', '我的版本', 400, true);
    expect(store.buffers[0].error).toBeNull();
    expect(store.isDirty('a.md')).toBe(false);

    // 备份成功并写盘后解除标记，恢复正常 3 参保存。
    store.updateContent('a.md', '后续编辑');
    await store.save('a.md');
    expect(mWrite.mock.calls.at(-1)).toEqual(['a.md', '后续编辑', 600]);
  });

  it('loadExternal 放弃覆盖后清除待备份标记（不会污染后续普通保存）', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '我的版本');
    mWrite.mockRejectedValueOnce({ code: 'E_IO_FAILURE', message: '覆盖前备份原文件失败' });
    await store.resolveConflict('a.md', 'keepMine');
    expect(store.buffers[0].backupBeforeOverwrite).toBe(true);

    mRead.mockResolvedValueOnce(note('外部最终版本', 700));
    await store.resolveConflict('a.md', 'loadExternal');
    expect(store.buffers[0].backupBeforeOverwrite).toBe(false);
    expect(store.buffers[0].content).toBe('外部最终版本');

    store.updateContent('a.md', '重新编辑');
    await store.save('a.md');
    expect(mWrite).toHaveBeenLastCalledWith('a.md', '重新编辑', 700);
  });
});

describe('目录重命名跟随子树（M1/M2 复核 major：FR-FILE-28）', () => {
  it('目录改名后，子树下所有已打开标签都指向新路径，且未保存内容不丢', async () => {
    const store = useEditorStore();
    await store.openNote('dir/a.md');
    await store.openNote('dir/sub/b.md');
    await store.openNote('other/c.md');
    const a = store.buffers.find((b) => b.relPath === 'dir/a.md');
    if (a) a.content = '改了没保存';
    const changed = store.followRenameUnder('dir', 'newdir');
    expect(changed).toBe(2);
    // 不断言"整个列表等于什么"（同一文件里的 store 是共享的，前面的用例可能留有标签），
    // 只断言本次改写的**定向结果**与旧路径不再存在。
    const paths = store.buffers.map((b) => b.relPath);
    expect(paths).toContain('newdir/a.md');
    expect(paths).toContain('newdir/sub/b.md');
    expect(paths).toContain('other/c.md');
    expect(paths).not.toContain('dir/a.md');
    expect(paths).not.toContain('dir/sub/b.md');
    const moved = store.buffers.find((b) => b.relPath === 'newdir/a.md');
    expect(moved?.content).toBe('改了没保存');
    expect(store.isDirty('newdir/a.md')).toBe(true);
  });

  it('不在该目录下的标签不受影响', async () => {
    const store = useEditorStore();
    await store.openNote('other/c.md');
    const before = store.buffers.map((b) => b.relPath);
    expect(store.followRenameUnder('dir', 'newdir')).toBe(0);
    expect(store.buffers.map((b) => b.relPath)).toEqual(before);
  });
});

describe('反链点击定位（FR-LINK-13）', () => {
  it('reveal 打开来源笔记并记下待定位行；clearReveal 清空', async () => {
    const store = useEditorStore();
    await store.reveal('dir/a.md', 7);
    expect(store.activeRelPath).toBe('dir/a.md');
    expect(store.pendingReveal).toEqual({ relPath: 'dir/a.md', line: 7 });
    store.clearReveal();
    expect(store.pendingReveal).toBeNull();
  });

  /**
   * D2 / 10.7 的**下层契约**：store 收到的已经是 MarkdownView 解析好的真实 relPath。
   *
   * 这里刻意不"兜底改写"目标（不补 .md、不取文件名、不换成显示名）—— 显示名到 relPath 的
   * 解析只发生在阅读态点击那一刻（`MarkdownView`，依据索引裁决的 `dstRelPath`）。
   * 若 store 再"智能解析"，反链/搜索这些本就传 relPath 的通路会被改错。
   */
  it('D2/10.7：reveal / openNoteInNewTab 一律按传入的 relPath 原样使用', async () => {
    const store = useEditorStore();
    mRead.mockResolvedValue(note('x'));
    await store.openNote('notes/anchor.md');
    const target = 'notes/子目录/B.md';
    await store.reveal(target, 3);
    expect(store.activeRelPath).toBe(target);
    expect(store.pendingReveal).toEqual({ relPath: target, line: 3 });
    // Ctrl/Cmd+Alt+点击的"新标签"语义：打开但不切走当前标签（FR-EDITOR-25）
    await store.openNoteInNewTab('notes/C.md');
    expect(store.buffers.some((buffer) => buffer.relPath === 'notes/C.md')).toBe(true);
    expect(store.activeRelPath).toBe(target);
    store.clearReveal();
  });

  it('consumeReveal：只在该笔记活动时定位一次；能力不足则如实降级', async () => {
    const { consumeReveal } = await import('@features/editor/adapter/consumeReveal');
    const seen: number[] = [];
    let degraded = 0;
    let req: { relPath: string; line: number } | null = { relPath: 'a.md', line: 5 };
    const stop = consumeReveal({
      current: () => req,
      active: () => 'a.md',
      clear: () => { req = null; },
      adapter: () => ({ revealLine: (line: number) => { seen.push(line); return false; } }),
      onDegrade: () => { degraded += 1; },
    });
    expect(seen).toEqual([5]);
    expect(degraded).toBe(1);
    expect(req).toBeNull();
    stop();
  });

  it('consumeReveal：活动笔记还不是请求的那篇时不消费', async () => {
    const { consumeReveal } = await import('@features/editor/adapter/consumeReveal');
    let calls = 0;
    const stop = consumeReveal({
      current: () => ({ relPath: 'b.md', line: 1 }),
      active: () => 'a.md',
      clear: () => {},
      adapter: () => ({ revealLine: () => { calls += 1; return true; } }),
    });
    expect(calls).toBe(0);
    stop();
  });
});

describe('打开/冲突失败要可见，不能只是"点了没反应"（审计 F1/F3）', () => {
  // 本 describe 必须自己重置 pinia：否则上一个用例的 store 状态会泄漏进来
  // （第一版就栽在这——断言看到的是别的用例留下的 activeRelPath 与 openError）。
  beforeEach(() => setActivePinia(createPinia()));

  it('openNote 失败时写进 store.openError，且不再向上抛（调用方用 void 也不会产生未处理 rejection）', async () => {
    const { noteRead } = await import('@core/ipc/commands');
    (noteRead as unknown as { mockRejectedValueOnce: (e: unknown) => void }).mockRejectedValueOnce(
      new Error('E_FILE_NOT_FOUND'),
    );
    const store = useEditorStore();
    await expect(store.openNote('gone.md')).resolves.toBeUndefined();
    expect(store.openError).toBeTruthy();
    expect(store.activeRelPath).toBeNull();
  });

  it('打开成功后清除 openError', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    expect(store.openError).toBeNull();
  });
});
