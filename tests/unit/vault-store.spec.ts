import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@core/ipc/commands', () => ({
  vaultList: vi.fn(),
  vaultCurrent: vi.fn(),
  vaultOpen: vi.fn(),
  vaultCreate: vi.fn(),
  vaultPin: vi.fn(),
  vaultRename: vi.fn(),
  vaultRegisterRemove: vi.fn(),
  vaultRelocate: vi.fn(),
  systemInfo: vi.fn(),
  vaultClose: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

import { open as openDialog } from '@tauri-apps/plugin-dialog';
import {
  vaultCreate,
  vaultCurrent,
  vaultList,
  vaultOpen,
  vaultPin,
  vaultRegisterRemove,
  vaultRelocate,
  vaultRename,
  systemInfo,
} from '@core/ipc/commands';
import { useVaultStore } from '@features/vault/stores/vault';

const mocked = vi.mocked(vaultList);

describe('useVaultStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mocked.mockReset();
  });

  it('成功刷新列表', async () => {
    mocked.mockResolvedValue([{ id: 1, absPath: 'C:/v', displayName: 'v' }]);
    const store = useVaultStore();
    await store.refresh();
    expect(store.items).toEqual([{ id: 1, displayName: 'v', absPath: 'C:/v' }]);
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
  });

  it('失败时记录 KpError 的中文提示且不抛出', async () => {
    mocked.mockRejectedValue({ code: 'E_VAULT_NOT_OPEN', message: '当前没有打开的知识库' });
    const store = useVaultStore();
    await store.refresh();
    expect(store.error).toBe('当前没有打开的知识库');
    expect(store.items).toEqual([]);
  });
});

describe('useVaultStore · Vault 入口流程（FR-VAULT-01/02/03/07/08）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mocked.mockResolvedValue([]);
  });

  it('open：选择框取消时不做任何事', async () => {
    vi.mocked(openDialog).mockResolvedValue(null);
    const store = useVaultStore();
    expect(await store.open()).toBe(false);
    expect(vaultOpen).not.toHaveBeenCalled();
  });

  it('open：成功后 current 更新并刷新列表', async () => {
    vi.mocked(openDialog).mockResolvedValue('C:/v');
    vi.mocked(vaultOpen).mockResolvedValue({ root: 'C:/v', displayName: 'v', vaultId: 1, caseInsensitiveFs: true });
    const store = useVaultStore();
    expect(await store.open()).toBe(true);
    expect(store.current?.root).toBe('C:/v');
    expect(mocked).toHaveBeenCalled();
  });

  it('open：路径失效且已在列表中 → 进入 AC-VAULT-02 的引导态', async () => {
    mocked.mockResolvedValue([{ id: 7, absPath: 'C:/gone', displayName: '库', pinned: false }]);
    await useVaultStore().refresh();
    // 后端真实载荷（Rust `AppError::VaultPathInvalid` 的文案只有路径、不含注册名）。
    vi.mocked(vaultOpen).mockRejectedValue({
      code: 'E_VAULT_PATH_INVALID',
      message: '知识库路径不存在或不可访问：C:/gone',
    });
    const store = useVaultStore();
    expect(await store.open('C:/gone')).toBe(false);
    expect(store.pathError?.vault.id).toBe(7);
    // AC-VAULT-02 原文口径：提示必须包含注册显示名与路径，不能照抄后端只有路径的 message。
    expect(store.pathError?.message).toBe('无法访问知识库「库」，路径「C:/gone」不存在或不可访问');
    expect(store.error).toBeNull();
  });

  it('open：未注册的路径失效只记 error，不进入路径引导态（无注册名/无 id 可移除）', async () => {
    mocked.mockResolvedValue([]);
    const store = useVaultStore();
    vi.mocked(vaultOpen).mockRejectedValue({
      code: 'E_VAULT_PATH_INVALID',
      message: '知识库路径不存在或不可访问：C:/not-registered',
    });
    expect(await store.open('C:/not-registered')).toBe(false);
    expect(store.pathError).toBeNull();
    expect(store.error).toBe('知识库路径不存在或不可访问：C:/not-registered');
  });

  it('open：其它错误只记 error，不进入路径引导态', async () => {
    vi.mocked(vaultOpen).mockRejectedValue({ code: 'E_IO_FAILURE', message: '读写失败' });
    const store = useVaultStore();
    expect(await store.open('C:/v')).toBe(false);
    expect(store.pathError).toBeNull();
    expect(store.error).toBe('读写失败');
  });

  it('create：失败时记录错误', async () => {
    vi.mocked(vaultCreate).mockRejectedValue({ code: 'E_IO_FAILURE', message: '无法创建知识库' });
    const store = useVaultStore();
    expect(await store.create('C:/new')).toBe(false);
    expect(store.error).toBe('无法创建知识库');
  });

  it('remove：移除后清掉指向它的路径引导态', async () => {
    mocked.mockResolvedValue([{ id: 7, absPath: 'C:/gone', displayName: '库', pinned: false }]);
    const store = useVaultStore();
    await store.refresh();
    vi.mocked(vaultOpen).mockRejectedValue({
      code: 'E_VAULT_PATH_INVALID',
      message: '知识库路径不存在或不可访问：C:/gone',
    });
    await store.open('C:/gone');
    expect(store.pathError).not.toBeNull();
    await store.remove(7);
    expect(vaultRegisterRemove).toHaveBeenCalledWith(7);
    expect(store.pathError).toBeNull();
  });

  it('relocate：重新定位成功后清除引导态', async () => {
    vi.mocked(openDialog).mockResolvedValue('C:/moved');
    vi.mocked(vaultRelocate).mockResolvedValue({ root: 'C:/moved', displayName: '库', vaultId: 7, caseInsensitiveFs: true });
    const store = useVaultStore();
    await store.relocate(7);
    expect(vaultRelocate).toHaveBeenCalledWith(7, 'C:/moved');
    expect(store.pathError).toBeNull();
  });

  it('pin / rename 转发到命令', async () => {
    const store = useVaultStore();
    await store.pin(3, true);
    await store.rename(3, '新名');
    expect(vaultPin).toHaveBeenCalledWith(3, true);
    expect(vaultRename).toHaveBeenCalledWith(3, '新名');
  });

  it('restoreCurrent：命令失败时记错误不抛出', async () => {
    vi.mocked(vaultCurrent).mockRejectedValue({ code: 'E_DB_ERROR', message: '全局库不可用' });
    const store = useVaultStore();
    await store.restoreCurrent();
    expect(store.error).toBe('全局库不可用');
  });
});

describe('useVaultStore · AC-VAULT-02 启动失效 Vault（FR-VAULT-08）', () => {
  const FAILURE = {
    vaultId: 7,
    name: '已失效的库',
    absPath: 'C:/gone',
    reason: 'path_unavailable' as const,
    message: '无法访问知识库「已失效的库」，路径「C:/gone」不存在或不可访问',
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mocked.mockResolvedValue([{ id: 7, absPath: 'C:/gone', displayName: '已失效的库', pinned: false }]);
  });

  it('applyStartupFailure：system_info 的失效信息直接进入引导态（匹配列表项 id）', async () => {
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    const store = useVaultStore();
    await store.refresh();
    store.applyStartupFailure(FAILURE);
    expect(store.pathError?.vault).toMatchObject({ id: 7, displayName: '已失效的库', absPath: 'C:/gone' });
    expect(store.pathError?.message).toBe('无法访问知识库「已失效的库」，路径「C:/gone」不存在或不可访问');
  });

  it('applyStartupFailure：正常启动（null/undefined）不显示任何提示', async () => {
    const store = useVaultStore();
    store.applyStartupFailure(null);
    store.applyStartupFailure(undefined);
    expect(store.pathError).toBeNull();
  });

  it('applyStartupFailure：列表里没有该项时用失效信息兜底，仍可重新定位/移除', async () => {
    mocked.mockResolvedValue([]);
    const store = useVaultStore();
    await store.refresh();
    store.applyStartupFailure(FAILURE);
    expect(store.pathError?.vault).toMatchObject({ id: 7, displayName: '已失效的库', absPath: 'C:/gone' });
  });

  it('applyStartupFailure：已打开 Vault 或已有用户触发的提示时不覆盖', async () => {
    vi.mocked(vaultCurrent).mockResolvedValue({ root: 'C:/v', displayName: 'v', vaultId: 1, caseInsensitiveFs: true });
    const store = useVaultStore();
    await store.restoreCurrent();
    store.applyStartupFailure(FAILURE);
    expect(store.pathError).toBeNull();

    setActivePinia(createPinia());
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    const fresh = useVaultStore();
    await fresh.refresh();
    vi.mocked(vaultOpen).mockRejectedValue({ code: 'E_VAULT_PATH_INVALID', message: '知识库路径不存在或不可访问：C:/gone' });
    await fresh.open('C:/gone');
    const userMessage = fresh.pathError?.message;
    fresh.applyStartupFailure({ ...FAILURE, message: '不应覆盖用户已看到的提示' });
    expect(fresh.pathError?.message).toBe(userMessage);
  });

  it('remove / relocate 成功后引导态清除（供欢迎页按钮使用）', async () => {
    const store = useVaultStore();
    await store.refresh();
    store.applyStartupFailure(FAILURE);
    await store.remove(7);
    expect(vaultRegisterRemove).toHaveBeenCalledWith(7);
    expect(store.pathError).toBeNull();

    store.applyStartupFailure(FAILURE);
    vi.mocked(openDialog).mockResolvedValue('C:/moved');
    vi.mocked(vaultRelocate).mockResolvedValue({ root: 'C:/moved', displayName: '已失效的库', vaultId: 7, caseInsensitiveFs: true });
    await store.relocate(7);
    expect(vaultRelocate).toHaveBeenCalledWith(7, 'C:/moved');
    expect(store.pathError).toBeNull();
  });
});

describe('useVaultStore · 全局库恢复/降级一次性检查（FR-GLOBAL-01、DEBT-20/41/60）', () => {
  const REBUILT = {
    platform: 'win32', arch: 'x86_64', version: '0.1.0',
    globalDbRebuilt: true,
    globalDbBackup: 'global.db.corrupt-1798740347',
    globalDbReason: 'file is not a database',
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mocked.mockResolvedValue([]);
  });

  it('systemInfo 只在会话内成功取一次：并发/重复检查共享同一结果', async () => {
    vi.mocked(systemInfo).mockResolvedValue(REBUILT);
    const store = useVaultStore();
    const [first, second] = await Promise.all([store.checkGlobalRecovery(), store.checkGlobalRecovery()]);
    const third = await store.checkGlobalRecovery();
    expect(systemInfo).toHaveBeenCalledTimes(1);
    expect(first).toEqual(REBUILT);
    expect(second).toEqual(REBUILT);
    expect(third).toEqual(REBUILT);
    expect(store.globalRecovery).toEqual({ backup: 'global.db.corrupt-1798740347', reason: 'file is not a database' });
    expect(store.globalDegraded).toBeNull();
  });

  it('dismissGlobalRecovery 清空恢复与降级横幅；之后重复检查不会重新置位（只提示一次）', async () => {
    vi.mocked(systemInfo).mockResolvedValue({
      ...REBUILT, globalDbDegraded: true, globalDbDegradedReason: '数据库被占用',
    });
    const store = useVaultStore();
    await store.checkGlobalRecovery();
    expect(store.globalRecovery?.backup).toBe('global.db.corrupt-1798740347');
    expect(store.globalDegraded).toBe('数据库被占用');
    store.dismissGlobalRecovery();
    expect(store.globalRecovery).toBeNull();
    expect(store.globalDegraded).toBeNull();
    await store.checkGlobalRecovery();
    expect(store.globalRecovery).toBeNull();
    expect(store.globalDegraded).toBeNull();
    expect(systemInfo).toHaveBeenCalledTimes(1);
  });

  it('clearGlobalRecovery（applyVaultScope 清理语义）只清恢复横幅，不误清未决降级', async () => {
    vi.mocked(systemInfo).mockResolvedValue({
      ...REBUILT, globalDbDegraded: true, globalDbDegradedReason: '数据库被占用',
    });
    const store = useVaultStore();
    await store.checkGlobalRecovery();
    store.clearGlobalRecovery();
    expect(store.globalRecovery).toBeNull();
    expect(store.globalDegraded).toBe('数据库被占用');
  });

  it('检查失败不置缓存（可重试）、不抛出，并保留非空 warn（R-15）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(systemInfo).mockRejectedValueOnce({ code: 'E_DB_ERROR', message: '全局库不可用' });
      const store = useVaultStore();
      expect(await store.checkGlobalRecovery()).toBeNull();
      expect(store.globalRecovery).toBeNull();
      expect(warn).toHaveBeenCalledWith('全局库状态读取失败（不影响主流程）', '全局库不可用');
      // 失败未置位 ⇒ 工作区稍后仍可重试并成功拿到重建信息。
      vi.mocked(systemInfo).mockResolvedValueOnce(REBUILT);
      expect((await store.checkGlobalRecovery())?.globalDbRebuilt).toBe(true);
      expect(systemInfo).toHaveBeenCalledTimes(2);
      expect(store.globalRecovery?.backup).toBe('global.db.corrupt-1798740347');
    } finally {
      warn.mockRestore();
    }
  });

  it('启动失效信息只交给首个调用方：重复检查不再返回旧 lastVaultUnavailable（避免移除后重挂再提示）', async () => {
    const failure = {
      vaultId: 7, name: '已失效的库', absPath: 'C:/gone', reason: 'path_unavailable' as const,
      message: '无法访问知识库「已失效的库」，路径「C:/gone」不存在或不可访问',
    };
    vi.mocked(systemInfo).mockResolvedValue({ ...REBUILT, lastVaultUnavailable: failure });
    const store = useVaultStore();
    expect((await store.checkGlobalRecovery())?.lastVaultUnavailable?.vaultId).toBe(7);
    const again = await store.checkGlobalRecovery();
    expect(again?.lastVaultUnavailable).toBeNull();
    expect(again?.globalDbRebuilt).toBe(true);
    expect(systemInfo).toHaveBeenCalledTimes(1);
  });
});
