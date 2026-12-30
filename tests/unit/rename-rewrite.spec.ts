import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P0-04 / FR-FILE-20/22/25/28 / AC-FILE-01/02 / AC-LINK-03：
 * 文件树重命名/移动的**链接改写确认流**（RenameRewriteDialog + renameRewrite store）。
 *
 * 判据：先只读预览（N 文件 M 处 / skipped）→ 取消不动 → 确认才 apply → 成功后编辑器/树跟随；
 * 预览/执行/回滚失败都在对话框可见；0 处链接仍可完成改名；回滚反向跟随并显示结果。
 */
vi.mock('@core/ipc/commands', () => ({
  noteCreate: vi.fn(),
  folderCreate: vi.fn(),
  fileRename: vi.fn(),
  fileMove: vi.fn(),
  fileDelete: vi.fn(),
  fileValidateName: vi.fn(async () => ({ valid: true })),
  vaultCurrent: vi.fn(async () => ({ root: 'C:/vault', displayName: 'vault', caseInsensitiveFs: true })),
}));

const hoisted = vi.hoisted(() => ({
  nodeAdded: vi.fn(async () => {}),
  pathMoved: vi.fn(),
  pathRemoved: vi.fn(),
  followRenameUnder: vi.fn(),
  reveal: vi.fn(async () => {}),
  preview: vi.fn(),
  apply: vi.fn(),
  rollback: vi.fn(),
}));

vi.mock('@features/file-tree/stores/fileTree', () => ({
  useFileTreeStore: () => ({
    nodeAdded: hoisted.nodeAdded,
    pathMoved: hoisted.pathMoved,
    pathRemoved: hoisted.pathRemoved,
  }),
}));
vi.mock('@features/editor', () => ({
  useEditorStore: () => ({
    buffers: [],
    openNote: vi.fn(async () => {}),
    reveal: hoisted.reveal,
    followRenameUnder: hoisted.followRenameUnder,
    dirtyAmong: () => [],
  }),
}));
vi.mock('@core/ipc/linkCommands', () => ({
  linkBacklinks: vi.fn(async () => []),
  linkRewritePreview: hoisted.preview,
  linkRewriteApply: hoisted.apply,
  linkRewriteRollback: hoisted.rollback,
}));

import RenameRewriteDialog from '@features/file-tree/components/RenameRewriteDialog.vue';
import { useFileOpsStore, useRenameRewriteStore } from '@features/file-tree';
import type { RewritePreview } from '@core/ipc/linkCommands';

function previewOf(from: string, to: string, over: Partial<RewritePreview> = {}): RewritePreview {
  return {
    previewId: 'p1', fromRef: from, toRef: to, rename: { from, to },
    fileCount: 1, spanCount: 2, skipped: [], edits: [], createdAtMs: 1,
    ...over,
  };
}

async function setup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(RenameRewriteDialog, { global: { plugins: [pinia] } });
  const ops = useFileOpsStore();
  const rw = useRenameRewriteStore();
  await flushPromises();
  return { wrapper, ops, rw };
}

/** 打开重命名/移动并提交 FileOpsDialog（进入改写确认流）。 */
async function submitRename(ops: ReturnType<typeof useFileOpsStore>, from: string, value: string) {
  ops.openRename(from);
  ops.dialog!.value = value;
  await ops.submit();
  await flushPromises();
}

describe('RenameRewriteDialog：改名/移动的链接改写确认流（P0-04）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.preview.mockReset();
    hoisted.apply.mockReset();
    hoisted.rollback.mockReset();
    hoisted.followRenameUnder.mockReset();
    hoisted.pathMoved.mockReset();
    hoisted.nodeAdded.mockReset().mockResolvedValue(undefined);
  });

  it('预览后取消：显示 N 文件 M 处与 skipped；不调用 apply，编辑器/树不动（取消零改动）', async () => {
    hoisted.preview.mockResolvedValue(previewOf('dir/a.md', 'dir/b.md', {
      fileCount: 2, spanCount: 3, skipped: ['blocked.md（读取失败）'],
      edits: [
        { relPath: 'x.md', hits: 2, occurrences: [] },
        { relPath: 'y.md', hits: 1, occurrences: [] },
      ],
    }));
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'dir/a.md', 'b.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-summary"]').exists()).toBe(true));
    // 改名规格是 Vault 相对路径，预览与执行带同一份
    expect(hoisted.preview).toHaveBeenCalledWith('dir/a.md', 'dir/b.md', { from: 'dir/a.md', to: 'dir/b.md' });
    expect(ops.dialog).toBeNull(); // 原 FileOpsDialog 已关闭
    expect(wrapper.get('[data-testid="rename-rewrite-target"]').text()).toContain('dir/a.md');
    expect(wrapper.get('[data-testid="rename-rewrite-target"]').text()).toContain('dir/b.md');
    expect(wrapper.get('[data-testid="rename-rewrite-summary"]').text()).toContain('将修改 2 个文件中的 3 处链接');
    expect(wrapper.get('[data-testid="rename-rewrite-skipped"]').text()).toContain('blocked.md');
    expect(wrapper.get('[data-testid="rename-rewrite-edits"]').text()).toContain('x.md（2 处）');

    await wrapper.get('[data-testid="rename-rewrite-cancel"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).not.toHaveBeenCalled();
    expect(hoisted.followRenameUnder).not.toHaveBeenCalled();
    expect(hoisted.pathMoved).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="rename-rewrite-dialog"]').exists()).toBe(false);
  });

  it('预览失败（目标已存在/越界/读写失败）在对话框可见，不执行 apply；重新预览成功后可确认', async () => {
    hoisted.preview.mockRejectedValueOnce({ code: 'E_FILE_EXISTS', message: '目标已存在：dir/b.md' });
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'dir/a.md', 'b.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-error"]').exists()).toBe(true));
    expect(wrapper.get('[data-testid="rename-rewrite-error"]').text()).toContain('目标已存在：dir/b.md');
    expect(wrapper.find('[data-testid="rename-rewrite-apply"]').exists()).toBe(false);
    expect(hoisted.apply).not.toHaveBeenCalled();
    expect(hoisted.followRenameUnder).not.toHaveBeenCalled();

    hoisted.preview.mockResolvedValueOnce(previewOf('dir/a.md', 'dir/b.md'));
    await wrapper.get('[data-testid="rename-rewrite-retry"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-summary"]').exists()).toBe(true));
    expect(hoisted.preview).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="rename-rewrite-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="rename-rewrite-apply"]').attributes('disabled')).toBeUndefined();
  });

  it('确认执行 → apply(previewId,{from,to})，编辑器/树跟随；回滚反向跟随并显示结果', async () => {
    hoisted.preview.mockResolvedValue(previewOf('dir/a.md', 'dir/b.md', { fileCount: 2, spanCount: 3 }));
    hoisted.apply.mockResolvedValue({ operationId: 'op1', fileCount: 2, spanCount: 3 });
    hoisted.rollback.mockResolvedValue(undefined);
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'dir/a.md', 'b.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-apply"]').exists()).toBe(true));
    expect(hoisted.followRenameUnder).not.toHaveBeenCalled();
    expect(hoisted.pathMoved).not.toHaveBeenCalled();

    await wrapper.get('[data-testid="rename-rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenCalledWith('p1', { from: 'dir/a.md', to: 'dir/b.md' });
    expect(hoisted.followRenameUnder).toHaveBeenCalledWith('dir/a.md', 'dir/b.md');
    expect(hoisted.pathMoved).toHaveBeenCalledWith('dir/a.md', 'dir/b.md');
    expect(wrapper.get('[data-testid="rename-rewrite-applied"]').text()).toContain('改写 2 个文件');
    expect(ops.notice).toContain('已重命名为 dir/b.md');

    await wrapper.get('[data-testid="rename-rewrite-rollback"]').trigger('click');
    await flushPromises();
    expect(hoisted.rollback).toHaveBeenCalledWith('op1');
    expect(hoisted.followRenameUnder).toHaveBeenLastCalledWith('dir/b.md', 'dir/a.md');
    expect(hoisted.pathMoved).toHaveBeenLastCalledWith('dir/b.md', 'dir/a.md');
    expect(wrapper.get('[data-testid="rename-rewrite-rolled-back"]').text()).toContain('已回滚');
    expect(ops.notice).toContain('已回滚');
  });

  it('执行失败（读写失败/预览过期）在对话框可见、不跟随编辑器/树；重新预览后可再执行', async () => {
    hoisted.preview
      .mockResolvedValueOnce(previewOf('dir/a.md', 'dir/b.md'))
      .mockResolvedValueOnce(previewOf('dir/a.md', 'dir/b.md', { previewId: 'p2' }));
    hoisted.apply
      .mockRejectedValueOnce({ code: 'E_REWRITE_FAILED', message: '写入失败：没有权限' })
      .mockResolvedValueOnce({ operationId: 'op2', fileCount: 1, spanCount: 2 });
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'dir/a.md', 'b.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-apply"]').exists()).toBe(true));
    await wrapper.get('[data-testid="rename-rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="rename-rewrite-error"]').text()).toContain('写入失败：没有权限');
    expect(hoisted.followRenameUnder).not.toHaveBeenCalled();
    expect(hoisted.pathMoved).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="rename-rewrite-rollback"]').exists()).toBe(false);

    // apply 失败已消费 previewId：先重新预览，再执行
    await wrapper.get('[data-testid="rename-rewrite-retry"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-apply"]').exists()).toBe(true));
    await wrapper.get('[data-testid="rename-rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenLastCalledWith('p2', { from: 'dir/a.md', to: 'dir/b.md' });
    expect(hoisted.followRenameUnder).toHaveBeenCalledWith('dir/a.md', 'dir/b.md');
    expect(hoisted.pathMoved).toHaveBeenCalledWith('dir/a.md', 'dir/b.md');
  });

  it('AC-LINK-03 场景：重命名被 300 处引用的笔记 → 预览显示 300 处，确认后编辑器/树跟随', async () => {
    hoisted.preview.mockResolvedValue(previewOf('A.md', 'B.md', {
      fileCount: 1, spanCount: 300,
      edits: [{ relPath: 'refs.md', hits: 300, occurrences: [] }],
    }));
    hoisted.apply.mockResolvedValue({ operationId: 'op-ac03', fileCount: 1, spanCount: 300 });
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'A.md', 'B.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-summary"]').exists()).toBe(true));
    expect(wrapper.get('[data-testid="rename-rewrite-summary"]').text()).toContain('将修改 1 个文件中的 300 处链接');
    expect(wrapper.get('[data-testid="rename-rewrite-edits"]').text()).toContain('refs.md（300 处）');
    await wrapper.get('[data-testid="rename-rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenCalledWith('p1', { from: 'A.md', to: 'B.md' });
    expect(hoisted.followRenameUnder).toHaveBeenCalledWith('A.md', 'B.md');
    expect(hoisted.pathMoved).toHaveBeenCalledWith('A.md', 'B.md');
    expect(wrapper.get('[data-testid="rename-rewrite-applied"]').text()).toContain('300 处链接');
  });

  it('0 处链接仍可完成改名：预览 0 文件 0 处，确认按钮可用并执行 apply', async () => {
    hoisted.preview.mockResolvedValue(previewOf('A.md', 'B.md', { fileCount: 0, spanCount: 0, edits: [] }));
    hoisted.apply.mockResolvedValue({ operationId: 'op0', fileCount: 0, spanCount: 0 });
    const { wrapper, ops } = await setup();
    await submitRename(ops, 'A.md', 'B.md');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-summary"]').exists()).toBe(true));
    expect(wrapper.get('[data-testid="rename-rewrite-summary"]').text()).toContain('将修改 0 个文件中的 0 处链接');
    expect(wrapper.get('[data-testid="rename-rewrite-no-links"]').text()).toContain('仍会完成重命名');
    const apply = wrapper.get('[data-testid="rename-rewrite-apply"]');
    expect(apply.attributes('disabled')).toBeUndefined();
    await apply.trigger('click');
    await flushPromises();
    expect(hoisted.apply).toHaveBeenCalledWith('p1', { from: 'A.md', to: 'B.md' });
    expect(hoisted.followRenameUnder).toHaveBeenCalledWith('A.md', 'B.md');
    expect(hoisted.pathMoved).toHaveBeenCalledWith('A.md', 'B.md');
  });

  it('文件夹移动：标题为移动文件夹；回滚失败保留已执行状态并显示原因（R-15，不反向跟随）', async () => {
    hoisted.preview.mockResolvedValue(previewOf('docs', 'arch/docs'));
    hoisted.apply.mockResolvedValue({ operationId: 'op-folder', fileCount: 2, spanCount: 4 });
    hoisted.rollback.mockRejectedValue({ code: 'E_ROLLBACK_FAILED', message: '回滚失败：备份文件缺失' });
    const { wrapper, ops } = await setup();
    ops.openMove('docs', true);
    ops.dialog!.value = 'arch/docs';
    await ops.submit();
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.find('[data-testid="rename-rewrite-apply"]').exists()).toBe(true));
    expect(wrapper.get('.kp-rename__title').text()).toBe('移动文件夹');
    expect(hoisted.preview).toHaveBeenCalledWith('docs', 'arch/docs', { from: 'docs', to: 'arch/docs' });
    await wrapper.get('[data-testid="rename-rewrite-apply"]').trigger('click');
    await flushPromises();
    expect(hoisted.pathMoved).toHaveBeenCalledWith('docs', 'arch/docs');
    await wrapper.get('[data-testid="rename-rewrite-rollback"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="rename-rewrite-rollback-error"]').text()).toContain('备份文件缺失');
    expect(hoisted.followRenameUnder).not.toHaveBeenCalledWith('arch/docs', 'docs');
    expect(hoisted.pathMoved).not.toHaveBeenCalledWith('arch/docs', 'docs');
    // 仍保留回滚按钮可重试
    expect(wrapper.find('[data-testid="rename-rewrite-rollback"]').exists()).toBe(true);
  });

  it('预览在飞时取消：迟到的预览结果不会重开对话框，也不执行 apply', async () => {
    let resolvePreview: (value: RewritePreview) => void = () => {};
    hoisted.preview.mockReturnValue(new Promise<RewritePreview>((resolve) => { resolvePreview = resolve; }));
    const { wrapper, ops, rw } = await setup();
    await submitRename(ops, 'dir/a.md', 'b.md');
    expect(wrapper.find('[data-testid="rename-rewrite-previewing"]').exists()).toBe(true);
    await wrapper.get('[data-testid="rename-rewrite-cancel"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="rename-rewrite-dialog"]').exists()).toBe(false);
    resolvePreview(previewOf('dir/a.md', 'dir/b.md'));
    await flushPromises();
    expect(rw.session).toBeNull();
    expect(wrapper.find('[data-testid="rename-rewrite-dialog"]').exists()).toBe(false);
    expect(hoisted.apply).not.toHaveBeenCalled();
  });
});
