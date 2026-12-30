//! 关窗刷盘（P1-06）：纯逻辑顺序/失败语义、单例安装、与真实编辑器 store 的接线。
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@core/ipc/commands', () => ({
  noteRead: vi.fn(),
  noteWrite: vi.fn(),
  preferenceGet: vi.fn(async () => ({ values: {} })),
  preferenceSet: vi.fn(async () => undefined),
}));
vi.mock('@core/ipc/preferences', () => ({
  schedulePreferenceSet: vi.fn(),
  flushPreferences: vi.fn(async () => undefined),
  preferenceFlushError: vi.fn(() => null),
}));

import { noteRead, noteWrite } from '@core/ipc/commands';
import { useEditorStore } from '@features/editor/stores/editor';
import {
  createCloseRequestHandler,
  editorCloseFlushOptions,
  getLastCloseFlushError,
  installCloseFlush,
  resetLastCloseFlushError,
  type CloseFlushDeps,
  type CloseFlushWindow,
  type CloseRequestEvent,
  type PendingWrite,
} from '@/app/closeFlush';

interface SpyEvent extends CloseRequestEvent {
  prevented: boolean;
}

function spyEvent(): SpyEvent {
  const event: SpyEvent = {
    prevented: false,
    preventDefault: () => {
      event.prevented = true;
    },
  };
  return event;
}

function baseDeps(overrides: Partial<CloseFlushDeps> = {}): CloseFlushDeps {
  return {
    saveAll: vi.fn(async () => {}),
    pendingWrites: vi.fn((): PendingWrite[] => []),
    flushPreferences: vi.fn(async () => null),
    destroy: vi.fn(async () => {}),
    onError: vi.fn(),
    ...overrides,
  };
}

function fakeWindow(): {
  win: CloseFlushWindow;
  handlers: Array<(event: CloseRequestEvent) => void | Promise<void>>;
  unlisten: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
} {
  const handlers: Array<(event: CloseRequestEvent) => void | Promise<void>> = [];
  const unlisten = vi.fn();
  const destroy = vi.fn(async () => {});
  const win: CloseFlushWindow = {
    onCloseRequested: vi.fn(async (handler) => {
      handlers.push(handler);
      return unlisten;
    }),
    destroy,
  };
  return { win, handlers, unlisten, destroy };
}

beforeEach(() => {
  resetLastCloseFlushError();
});

describe('关窗刷盘纯逻辑（P1-06）', () => {
  it('成功路径：同步 preventDefault → saveAll → pendingWrites → flushPreferences → destroy', async () => {
    const calls: string[] = [];
    let prevented = false;
    let preventedWhenSaveStarted = false;
    const deps = baseDeps({
      saveAll: vi.fn(async () => {
        preventedWhenSaveStarted = prevented;
        calls.push('saveAll');
        await Promise.resolve();
      }),
      pendingWrites: vi.fn(() => {
        calls.push('pendingWrites');
        return [];
      }),
      flushPreferences: vi.fn(async () => {
        calls.push('flushPreferences');
        return null;
      }),
      destroy: vi.fn(async () => {
        calls.push('destroy');
      }),
    });
    const handler = createCloseRequestHandler(deps);
    const event = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
        prevented = true;
        calls.push('preventDefault');
      },
    };
    const running = handler(event);
    // Tauri 要求 preventDefault 在 handler 返回前同步调用；此处立即断言，不 await。
    expect(event.prevented, 'preventDefault 必须同步生效').toBe(true);
    expect(calls[0]).toBe('preventDefault');
    expect(preventedWhenSaveStarted, '保存必须发生在 preventDefault 之后').toBe(true);
    await running;
    expect(calls).toEqual(['preventDefault', 'saveAll', 'pendingWrites', 'flushPreferences', 'destroy']);
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it('保存后仍有未落盘/失败缓冲：保留窗口（不 destroy），记录错误与文件名', async () => {
    const pending: PendingWrite[] = [{ relPath: 'a.md', error: '覆盖前备份原文件失败' }];
    const deps = baseDeps({ pendingWrites: vi.fn(() => pending) });
    const handler = createCloseRequestHandler(deps);
    const event = spyEvent();
    await handler(event);
    expect(event.prevented).toBe(true);
    expect(deps.destroy).not.toHaveBeenCalled();
    expect(deps.flushPreferences).not.toHaveBeenCalled();
    expect(deps.onError).toHaveBeenCalledTimes(1);
    const message = vi.mocked(deps.onError).mock.calls[0][0];
    expect(message).toContain('仍有 1 个标签未保存');
    expect(message).toContain('a.md');
    expect(message).toContain('覆盖前备份原文件失败');
  });

  it('脏缓冲 error 为空（未写盘）时也给出明确错误并保留窗口', async () => {
    const deps = baseDeps({ pendingWrites: vi.fn(() => [{ relPath: 'b.md', error: null }]) });
    await createCloseRequestHandler(deps)(spyEvent());
    expect(deps.destroy).not.toHaveBeenCalled();
    const message = vi.mocked(deps.onError).mock.calls[0][0];
    expect(message).toContain('b.md');
    expect(message).toContain('内容尚未写入磁盘');
  });

  it('saveAll 抛异常：保留窗口并记录，不调用 destroy', async () => {
    const deps = baseDeps({
      saveAll: vi.fn(async () => {
        throw new Error('IPC 中断');
      }),
    });
    await createCloseRequestHandler(deps)(spyEvent());
    expect(deps.destroy).not.toHaveBeenCalled();
    expect(deps.pendingWrites).not.toHaveBeenCalled();
    expect(vi.mocked(deps.onError).mock.calls[0][0]).toContain('关闭前保存失败');
  });

  it('偏好 flush 失败：记录可见错误但仍关闭窗口（不因偏好问题困住用户）', async () => {
    const deps = baseDeps({ flushPreferences: vi.fn(async () => '数据库忙') });
    await createCloseRequestHandler(deps)(spyEvent());
    expect(deps.destroy).toHaveBeenCalledTimes(1);
    const message = vi.mocked(deps.onError).mock.calls[0][0];
    expect(message).toContain('偏好设置未保存');
    expect(message).toContain('数据库忙');
  });

  it('保存进行中再次收到关闭请求：仍 preventDefault，但不重复保存/销毁（防循环关闭）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saveCalls = 0;
    const deps = baseDeps({
      saveAll: vi.fn(async () => {
        saveCalls += 1;
        await gate;
      }),
    });
    const handler = createCloseRequestHandler(deps);
    const first = spyEvent();
    const second = spyEvent();
    const running = handler(first);
    await handler(second);
    expect(first.prevented).toBe(true);
    expect(second.prevented).toBe(true);
    release();
    await running;
    expect(saveCalls).toBe(1);
    expect(deps.destroy).toHaveBeenCalledTimes(1);
  });

  it('失败后允许重试关窗（不会被卡死）；destroy 失败也允许重试', async () => {
    let pending: PendingWrite[] = [{ relPath: 'a.md', error: '磁盘满' }];
    const destroy = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('窗口忙'))
      .mockResolvedValue(undefined);
    const deps = baseDeps({
      pendingWrites: vi.fn(() => pending),
      destroy,
    });
    const handler = createCloseRequestHandler(deps);
    await handler(spyEvent());
    expect(destroy).not.toHaveBeenCalled();
    pending = [];
    await handler(spyEvent());
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.onError).mock.calls.at(-1)![0]).toContain('关闭窗口失败');
    await handler(spyEvent());
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});

describe('关窗钩子安装（单例 / 非 Tauri 降级）', () => {
  it('通过窗口 API 注册一次；重复安装不重复注册；dispose 后可重装', async () => {
    const { win, handlers, unlisten, destroy } = fakeWindow();
    const options = {
      saveAll: vi.fn(async () => {}),
      pendingWrites: () => [],
      flushPreferences: async () => null,
      onError: vi.fn(),
      loadWindow: async () => win,
    };
    const dispose1 = await installCloseFlush(options);
    const dispose2 = await installCloseFlush(options);
    expect(dispose2, '重复安装应返回同一个注销函数').toBe(dispose1);
    expect(win.onCloseRequested, 'onCloseRequested 只能注册一次').toHaveBeenCalledTimes(1);
    expect(handlers).toHaveLength(1);

    const event = spyEvent();
    await handlers[0](event);
    expect(event.prevented).toBe(true);
    expect(options.saveAll).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);

    dispose1();
    expect(unlisten).toHaveBeenCalledTimes(1);
    const dispose3 = await installCloseFlush({ ...options, loadWindow: async () => win });
    expect(win.onCloseRequested).toHaveBeenCalledTimes(2);
    dispose3();
  });

  it('非 Tauri 环境（窗口 API 不可用）：安全降级为 noop，不抛错、不阻断启动', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dispose = await installCloseFlush({
        saveAll: vi.fn(async () => {}),
        pendingWrites: () => [],
        loadWindow: async () => {
          throw new Error('window.__TAURI_INTERNALS__ is undefined');
        },
      });
      expect(typeof dispose).toBe('function');
      expect(() => dispose()).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('关窗刷盘钩子未安装'), expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('bootstrap 接线等价：editorCloseFlushOptions + 真实 editor store', () => {
  const mRead = vi.mocked(noteRead);
  const mWrite = vi.mocked(noteWrite);
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    resetLastCloseFlushError();
    mRead.mockResolvedValue({ relPath: 'a.md', content: '已保存内容', mtimeMs: 100, sizeBytes: 15 });
    mWrite.mockResolvedValue({ relPath: 'a.md', newMtime: 200 });
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    errorSpy.mockRestore();
  });

  function installForStore(store: ReturnType<typeof useEditorStore>, win: CloseFlushWindow) {
    return installCloseFlush({
      ...editorCloseFlushOptions(store),
      flushPreferences: async () => null,
      loadWindow: async () => win,
    });
  }

  it('即使内容未改脏，关窗也会强制写盘（force:true），成功后 destroy', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    expect(store.isDirty('a.md')).toBe(false);
    const { win, handlers, destroy } = fakeWindow();
    disposers.push(await installForStore(store, win));
    const event = spyEvent();
    await handlers[0](event);
    expect(event.prevented).toBe(true);
    // force=true 的直接证据：未改脏的缓冲仍触发 note_write（否则外部删除后关窗会静默成功）。
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledWith('a.md', '已保存内容', 100);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(getLastCloseFlushError()).toBeNull();
  });

  it('有未保存编辑：关窗先写盘再 destroy', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '未保存的新内容');
    const { win, handlers, destroy } = fakeWindow();
    disposers.push(await installForStore(store, win));
    await handlers[0](spyEvent());
    expect(mWrite).toHaveBeenCalledWith('a.md', '未保存的新内容', 100);
    expect(store.isDirty('a.md')).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('保存失败：保留窗口、不 destroy；buffer.error 可见且错误被记录（不静默丢内容）', async () => {
    const store = useEditorStore();
    await store.openNote('a.md');
    store.updateContent('a.md', '不能丢的编辑');
    mWrite.mockRejectedValueOnce({ code: 'E_IO_FAILURE', message: '请确认磁盘空间充足、文件未被占用，然后重试' });
    const { win, handlers, destroy } = fakeWindow();
    disposers.push(await installForStore(store, win));
    await handlers[0](spyEvent());
    expect(destroy).not.toHaveBeenCalled();
    const buffer = store.buffers[0];
    expect(buffer.content).toBe('不能丢的编辑');
    expect(buffer.error).toBe('请确认磁盘空间充足、文件未被占用，然后重试');
    expect(store.isDirty('a.md')).toBe(true);
    expect(getLastCloseFlushError()).toContain('仍有 1 个标签未保存');
    expect(getLastCloseFlushError()).toContain('a.md');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('editorCloseFlushOptions 的 pendingWrites：error 非空或内容未落盘都算待保存', () => {
    const options = editorCloseFlushOptions({
      saveAll: vi.fn(async () => {}),
      buffers: [
        { relPath: 'a.md', content: '新', savedContent: '旧', error: null },
        { relPath: 'b.md', content: '同', savedContent: '同', error: '写入失败' },
        { relPath: 'c.md', content: '同', savedContent: '同', error: null },
      ],
    });
    expect(options.pendingWrites?.()).toEqual([
      { relPath: 'a.md', error: null },
      { relPath: 'b.md', error: '写入失败' },
    ]);
  });
});
