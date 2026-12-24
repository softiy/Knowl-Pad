import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@core/ipc/commands', () => ({
  fileDelete: vi.fn(async () => ({ relPath: 'f.md', trashedCount: 1 })),
  fileMove: vi.fn(), fileRename: vi.fn(), folderCreate: vi.fn(), noteCreate: vi.fn(), fileValidateName: vi.fn(),
  vaultCurrent: vi.fn(async () => ({ root: 'C:/vault', displayName: 'vault', caseInsensitiveFs: true })),
}));
vi.mock('@core/ipc/trashCommands', () => ({ trashDeleteBatch: vi.fn(), trashDeleteCancel: vi.fn(async () => undefined) }));
vi.mock('@core/ipc/events', () => ({ onTrashProgress: vi.fn(async () => vi.fn()) }));
vi.mock('@core/ipc/linkCommands', () => ({ linkBacklinks: vi.fn(async () => []) }));
const hoisted = vi.hoisted(() => ({ pathRemoved: vi.fn(), closeUnder: vi.fn() }));
vi.mock('@features/file-tree/stores/fileTree', () => ({ useFileTreeStore: () => ({ pathRemoved: hoisted.pathRemoved }) }));
vi.mock('@features/editor', () => ({ useEditorStore: () => ({ buffers: [], dirtyAmong: () => [], closeUnder: hoisted.closeUnder }) }));

import { onTrashProgress } from '@core/ipc/events';
import { trashDeleteBatch, trashDeleteCancel } from '@core/ipc/trashCommands';
import { useFileOpsStore } from '@features/file-tree';
import { batchDeleteState } from '@features/file-tree/stores/fileOpsBatch';

const mBatch = vi.mocked(trashDeleteBatch);
const mCancel = vi.mocked(trashDeleteCancel);
const mListen = vi.mocked(onTrashProgress);

describe('目录批删除 UI 链路（FR-TRASH-10 / D-68）', () => {
  let emit: ((p: unknown) => void) | undefined;
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    emit = undefined;
    mListen.mockImplementation(async (h) => { emit = h as (p: unknown) => void; return vi.fn(); });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('目录提交走 trash_delete_batch；进度回填状态；成功后仍刷新树', async () => {
    let resolve!: (v: { relPath: string; trashedCount: number }) => void;
    mBatch.mockReturnValue(new Promise((r) => { resolve = r; }));
    const ops = useFileOpsStore();
    ops.openDelete('dir', true);
    const pending = ops.submit();
    await vi.waitFor(() => expect(mBatch).toHaveBeenCalledTimes(1));
    const [rel, recursive, opId] = mBatch.mock.calls[0];
    expect([rel, recursive]).toEqual(['dir', true]);
    expect(typeof opId).toBe('string');
    expect(batchDeleteState.operationId).toBeNull();
    emit?.({ operationId: opId, phase: 'moving', done: 2, total: 5 });
    expect(batchDeleteState.operationId).toBe(opId);
    expect(batchDeleteState.done).toBe(2);
    expect(batchDeleteState.total).toBe(5);
    resolve({ relPath: 'dir', trashedCount: 5 });
    await pending;
    expect(hoisted.closeUnder).toHaveBeenCalledWith('dir');
    expect(hoisted.pathRemoved).toHaveBeenCalledWith('dir');
    expect(batchDeleteState.operationId).toBeNull();
    expect(ops.dialog).toBeNull();
  });

  it('批量取消：调用 cancel、收到 E_CANCELLED 后关闭对话框且不移除树节点', async () => {
    let reject!: (e: unknown) => void;
    mBatch.mockReturnValue(new Promise((_r, j) => { reject = j; }));
    const ops = useFileOpsStore();
    ops.openDelete('dir', true);
    const pending = ops.submit();
    await vi.waitFor(() => expect(mBatch).toHaveBeenCalledTimes(1));
    const opId = mBatch.mock.calls[0][2];
    emit?.({ operationId: opId, phase: 'moving', done: 0, total: 1 });
    expect(batchDeleteState.operationId).toBe(opId);
    const cancelling = (await import('@features/file-tree/stores/fileOpsBatch')).cancelDirectoryBatch();
    await vi.waitFor(() => expect(mCancel).toHaveBeenCalledWith(opId));
    reject({ code: 'E_CANCELLED', message: '操作已取消' });
    await pending;
    await cancelling;
    expect(mCancel).toHaveBeenCalledWith(opId);
    expect(hoisted.pathRemoved).not.toHaveBeenCalled();
    expect(ops.dialog).toBeNull();
    expect(ops.notice).toContain('已取消批量删除');
  });
});
