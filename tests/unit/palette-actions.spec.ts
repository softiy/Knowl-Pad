import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPaletteActions } from '@features/layout';
import { indexRebuild, indexStatus } from '@core/ipc/commands';

vi.mock('@core/ipc/commands', () => ({
  indexRebuild: vi.fn(async () => ({ indexed: 1, skipped: 0, durationMs: 1, cancelled: false, warnings: [] })),
  indexStatus: vi.fn(async () => ({ indexDir: 'd', indexDb: 'db', ready: true })),
}));

function actionsWith(refreshTree: () => Promise<void>) {
  return createPaletteActions({ refreshTree } as never, { quickOpen: vi.fn(), search: vi.fn(), tags: vi.fn() });
}

describe('命令面板「重新索引」执行体（FR-PALETTE-03，2026-12-16 补齐）', () => {
  beforeEach(() => {
    vi.mocked(indexRebuild).mockClear();
    vi.mocked(indexStatus).mockReset();
    vi.mocked(indexStatus).mockResolvedValue({ indexDir: 'd', indexDb: 'db', ready: true });
  });

  it('就绪时调用 index_rebuild(force=true) 并刷新文件树', async () => {
    const refreshTree = vi.fn(async () => {});
    await actionsWith(refreshTree).reindex();
    expect(indexStatus).toHaveBeenCalledTimes(1);
    expect(indexRebuild).toHaveBeenCalledWith(true);
    expect(refreshTree).toHaveBeenCalledTimes(1);
  });

  it('未就绪（启动对账/重建中）时拒绝且不触发重建（避免交错）', async () => {
    vi.mocked(indexStatus).mockResolvedValue({ indexDir: 'd', indexDb: 'db', ready: false });
    const refreshTree = vi.fn(async () => {});
    await expect(actionsWith(refreshTree).reindex()).rejects.toThrow('尚未就绪');
    expect(indexRebuild).not.toHaveBeenCalled();
    expect(refreshTree).not.toHaveBeenCalled();
  });
});
