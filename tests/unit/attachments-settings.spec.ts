import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock('@core/ipc/commands', () => ({ vaultStateGet: hoisted.get, vaultStateSet: hoisted.set }));

import {
  loadAttachmentSettings, saveAttachmentSettings,
} from '@features/attachments/settings';
import { attachmentTargetDir } from '@features/attachments/logic';

describe('AC-SET-02 / FR-ATTACH-02：Vault 级附件策略隔离真实读写路径', () => {
  const buckets = new Map<string, Record<string, unknown>>();
  let currentVault = 'A';
  beforeEach(() => {
    buckets.clear(); currentVault = 'A';
    hoisted.get.mockReset(); hoisted.set.mockReset();
    hoisted.get.mockImplementation(async () => ({ values: { ...(buckets.get(currentVault) ?? {}) } }));
    hoisted.set.mockImplementation(async (patch: Record<string, unknown>) => {
      buckets.set(currentVault, { ...(buckets.get(currentVault) ?? {}), ...patch });
    });
  });

  it('A=assets/ 根策略，切 B 是默认，再切回 A 仍是 assets/（不是只测 showHidden）', async () => {
    expect(await loadAttachmentSettings()).toEqual({ policy: 'sameDir', dir: 'attachments' });
    await saveAttachmentSettings({ policy: 'vaultRoot', dir: 'assets/' });
    expect(hoisted.set).toHaveBeenCalledWith({ 'files.attachmentPolicy': 'vaultRoot', 'files.attachmentDir': 'assets' });
    const a = await loadAttachmentSettings();
    expect(a).toEqual({ policy: 'vaultRoot', dir: 'assets' });
    expect(attachmentTargetDir(a.policy, a.dir, 'notes/n.md')).toBe('assets');

    currentVault = 'B';
    expect(await loadAttachmentSettings()).toEqual({ policy: 'sameDir', dir: 'attachments' });
    await saveAttachmentSettings({ policy: 'noteAssets', dir: 'ignored' });
    expect(await loadAttachmentSettings()).toEqual({ policy: 'noteAssets', dir: 'ignored' });
    expect(attachmentTargetDir('noteAssets', 'ignored', 'notes/n.md')).toBe('notes/n.assets');

    currentVault = 'A';
    expect(await loadAttachmentSettings()).toEqual({ policy: 'vaultRoot', dir: 'assets' });
  });

  it('读取失败回落默认而不炸；写入使用 vault_state 的键', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    hoisted.get.mockRejectedValueOnce(new Error('db down'));
    expect(await loadAttachmentSettings()).toEqual({ policy: 'sameDir', dir: 'attachments' });
    expect(warn).toHaveBeenCalled(); warn.mockRestore();
    await saveAttachmentSettings({ policy: 'sameDir', dir: 'x' });
    expect(hoisted.set).toHaveBeenCalledWith({ 'files.attachmentPolicy': 'sameDir', 'files.attachmentDir': 'x' });
  });
});
