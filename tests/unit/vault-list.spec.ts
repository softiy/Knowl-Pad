import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }));
vi.mock('@core/ipc/commands', () => ({
  vaultList: vi.fn(),
  vaultCurrent: vi.fn(async () => null),
  vaultOpen: vi.fn(),
  vaultCreate: vi.fn(),
  vaultPin: vi.fn(),
  vaultRename: vi.fn(),
  vaultRegisterRemove: vi.fn(),
  vaultRelocate: vi.fn(),
  systemInfo: vi.fn(),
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
  systemInfo,
} from '@core/ipc/commands';
import { useVaultStore, VaultList } from '@features/vault';

const mList = vi.mocked(vaultList);
const mOpen = vi.mocked(vaultOpen);
const mCreate = vi.mocked(vaultCreate);
const mPin = vi.mocked(vaultPin);
const mRemove = vi.mocked(vaultRegisterRemove);
const mRelocate = vi.mocked(vaultRelocate);
const mDialog = vi.mocked(openDialog);
const VAULT = { root: 'C:/v1', displayName: '库一', vaultId: 1, caseInsensitiveFs: true };
const ITEM = { id: 1, absPath: 'C:/v1', displayName: '库一', pinned: false, lastOpened: 1700000000000 };
const GONE_ITEM = { id: 7, absPath: 'C:/gone', displayName: '已失效的库', pinned: false };
const STARTUP_FAILURE = {
  vaultId: 7,
  name: '已失效的库',
  absPath: 'C:/gone',
  reason: 'path_unavailable' as const,
  message: '无法访问知识库「已失效的库」，路径「C:/gone」不存在或不可访问',
};

function mountList(pinia = createPinia()) {
  setActivePinia(pinia);
  const wrapper = mount(VaultList, { global: { plugins: [pinia] } });
  return { wrapper, store: useVaultStore(), pinia };
}

describe('VaultList / 欢迎页（FR-VAULT-01/02/03/07/08、AC-VAULT-02）', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mList.mockResolvedValue([ITEM]);
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    mOpen.mockResolvedValue(VAULT);
    mCreate.mockResolvedValue(VAULT);
    mDialog.mockResolvedValue(null);
    vi.mocked(systemInfo).mockResolvedValue({ platform: 'win32', arch: 'x86_64', version: '0.1.0' });
  });

  it('DEBT-41：降级启动落在 /welcome 时仍显示非模态原因并可关闭', async () => {
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0',
      globalDbDegraded: true,
      globalDbDegradedReason: '初始化数据库连接失败。请重试；若持续出现，请检查应用数据目录是否可写，或重启应用。',
    });
    const { wrapper } = mountList();
    await flushPromises();
    const banner = wrapper.find('[data-testid="welcome-global-degraded"]');
    expect(banner.exists()).toBe(true);
    expect(banner.attributes('role')).toBe('status');
    expect(banner.text()).toContain('默认设置启动');
    expect(banner.text()).toContain('上次打开的知识库未自动恢复');
    expect(banner.text()).toContain('检查应用数据目录');
    await wrapper.find('[data-testid="welcome-global-degraded-dismiss"]').trigger('click');
    expect(wrapper.find('[data-testid="welcome-global-degraded"]').exists()).toBe(false);
  });

  it('G2/DEBT-60：全局库损坏重建后欢迎页显示重建横幅（含备份文件名、role=status），可关闭', async () => {
    mList.mockResolvedValue([]); // 重建后注册表为空才落到 /welcome（G2 真机场景）
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0',
      globalDbRebuilt: true,
      globalDbBackup: 'global.db.corrupt-1798740347',
      globalDbReason: '初始化数据库连接失败。请重试；若持续出现，请检查应用数据目录是否可写，或重启应用。',
    });
    const { wrapper, store } = mountList();
    await flushPromises();
    const banner = wrapper.find('[data-testid="global-recovered"]');
    expect(banner.exists()).toBe(true);
    expect(banner.attributes('role')).toBe('status');
    expect(banner.text()).toContain('全局库已重建');
    expect(banner.text()).toContain('原文件已保留为「global.db.corrupt-1798740347」');
    expect(store.globalRecovery?.reason).toContain('初始化数据库连接失败'); // globalDbReason 同样被消费
    await wrapper.find('[data-testid="global-recovered-dismiss"]').trigger('click');
    expect(wrapper.find('[data-testid="global-recovered"]').exists()).toBe(false);
  });

  it('G2/DEBT-60：重建横幅只提示一次 —— 关闭后再检查/重挂同 Pinia 不重复出现，systemInfo 只取一次', async () => {
    mList.mockResolvedValue([]);
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0',
      globalDbRebuilt: true,
      globalDbBackup: 'global.db.corrupt-1798740347',
      globalDbReason: 'file is not a database',
    });
    const first = mountList();
    await flushPromises();
    expect(first.wrapper.find('[data-testid="global-recovered"]').exists()).toBe(true);
    await first.wrapper.find('[data-testid="global-recovered-dismiss"]').trigger('click');
    expect(first.wrapper.find('[data-testid="global-recovered"]').exists()).toBe(false);

    // 再次检查（例如进入工作区后的检查）不得把已关闭的横幅重新置位。
    await first.store.checkGlobalRecovery();
    await flushPromises();
    expect(first.wrapper.find('[data-testid="global-recovered"]').exists()).toBe(false);
    first.wrapper.unmount();

    // 同一 app 会话（同一 Pinia）重新挂载欢迎页：状态仍在缓存里，但横幅已关闭，且不再请求 system_info。
    const second = mountList(first.pinia);
    await flushPromises();
    expect(second.wrapper.find('[data-testid="global-recovered"]').exists()).toBe(false);
    expect(vi.mocked(systemInfo)).toHaveBeenCalledTimes(1);
  });

  it('G2/DEBT-60：正常启动不显示重建横幅', async () => {
    const { wrapper } = mountList();
    await flushPromises();
    expect(wrapper.find('[data-testid="global-recovered"]').exists()).toBe(false);
  });

  it('渲染列表项：名称、路径、最近打开时间与置顶状态', async () => {
    const { wrapper } = mountList();
    await flushPromises();
    expect(wrapper.find('[data-testid="vault-list"]').text()).toContain('库一');
    expect(wrapper.text()).toContain('C:/v1');
    expect(wrapper.find('[data-testid="vault-pin-1"]').text()).toContain('置顶');
  });

  it('「打开已有文件夹」走原生选择框 → vault_open → 进入工作区', async () => {
    mDialog.mockResolvedValue('C:/v1');
    const { wrapper } = mountList();
    await flushPromises();
    await wrapper.find('[data-testid="vault-open"]').trigger('click');
    await flushPromises();
    expect(mDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(mOpen).toHaveBeenCalledWith('C:/v1');
    expect(push).toHaveBeenCalledWith('/');
  });

  it('「新建知识库」→ vault_create', async () => {
    mDialog.mockResolvedValue('C:/new');
    const { wrapper } = mountList();
    await flushPromises();
    await wrapper.find('[data-testid="vault-create"]').trigger('click');
    await flushPromises();
    expect(mCreate).toHaveBeenCalledWith('C:/new');
  });

  it('置顶 / 重命名 / 移除（移除只删注册记录）', async () => {
    const { wrapper } = mountList();
    await flushPromises();
    await wrapper.find('[data-testid="vault-pin-1"]').trigger('click');
    expect(mPin).toHaveBeenCalledWith(1, true);

    await wrapper.find('[data-testid="vault-rename-1"]').trigger('click');
    await wrapper.find('[data-testid="vault-rename-input"]').setValue('新名字');
    await wrapper.find('[data-testid="vault-rename-confirm"]').trigger('click');
    await flushPromises();
    expect(vi.mocked((await import('@core/ipc/commands')).vaultRename)).toHaveBeenCalledWith(1, '新名字');

    await wrapper.find('[data-testid="vault-remove-1"]').trigger('click');
    expect(wrapper.find('[data-testid="vault-remove-confirm"]').text()).toContain('不会');
    await wrapper.find('[data-testid="vault-remove-confirm-ok"]').trigger('click');
    await flushPromises();
    expect(mRemove).toHaveBeenCalledWith(1);
  });

  it('AC-VAULT-02：路径失效 → 明确提示 + 重新定位 / 从列表移除', async () => {
    const { wrapper } = mountList();
    await flushPromises();
    // 后端真实错误载荷（Rust `AppError::VaultPathInvalid` 只带路径）；AC 原文提示由前端用真实注册名拼出。
    mOpen.mockRejectedValueOnce({ code: 'E_VAULT_PATH_INVALID', message: '知识库路径不存在或不可访问：C:/v1' });
    mRelocate.mockResolvedValue(VAULT);
    mDialog.mockResolvedValue('C:/moved');
    await wrapper.find('[data-testid="vault-item-1"] button').trigger('click');
    await flushPromises();
    const banner = wrapper.find('[data-testid="vault-path-error"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('无法访问知识库「库一」，路径「C:/v1」不存在或不可访问');

    await wrapper.find('[data-testid="vault-relocate"]').trigger('click');
    await flushPromises();
    expect(mRelocate).toHaveBeenCalledWith(1, 'C:/moved');
    expect(wrapper.find('[data-testid="vault-path-error"]').exists()).toBe(false);
  });

  it('AC-VAULT-02：启动即失效 → 无需点击自动显示原文提示与「重新定位 / 从列表移除」', async () => {
    mList.mockResolvedValue([GONE_ITEM]);
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0', lastVaultUnavailable: STARTUP_FAILURE,
    });
    const { wrapper } = mountList();
    await flushPromises();
    const banner = wrapper.find('[data-testid="vault-path-error"]');
    expect(banner.exists()).toBe(true);
    expect(banner.attributes('role')).toBe('alert');
    expect(banner.text()).toContain('无法访问知识库「已失效的库」，路径「C:/gone」不存在或不可访问');
    expect(wrapper.find('[data-testid="vault-relocate"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="vault-remove"]').exists()).toBe(true);
    expect(mOpen, '启动即失效不得依赖用户点击才提示').not.toHaveBeenCalled();
  });

  it('AC-VAULT-02：启动失效后「重新定位」可用并清除提示', async () => {
    mList.mockResolvedValue([GONE_ITEM]);
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0', lastVaultUnavailable: STARTUP_FAILURE,
    });
    mDialog.mockResolvedValue('C:/moved');
    mRelocate.mockResolvedValue({ root: 'C:/moved', displayName: '已失效的库', vaultId: 7, caseInsensitiveFs: true });
    const { wrapper } = mountList();
    await flushPromises();
    await wrapper.find('[data-testid="vault-relocate"]').trigger('click');
    await flushPromises();
    expect(mDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(mRelocate).toHaveBeenCalledWith(7, 'C:/moved');
    expect(wrapper.find('[data-testid="vault-path-error"]').exists()).toBe(false);
  });

  it('AC-VAULT-02：启动失效后「从列表移除」可用（仅删注册记录）并清除提示', async () => {
    mList.mockResolvedValue([GONE_ITEM]);
    vi.mocked(vaultCurrent).mockResolvedValue(null);
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0', lastVaultUnavailable: STARTUP_FAILURE,
    });
    const { wrapper } = mountList();
    await flushPromises();
    await wrapper.find('[data-testid="vault-remove"]').trigger('click');
    expect(wrapper.find('[data-testid="vault-remove-confirm"]').text()).toContain('已失效的库');
    await wrapper.find('[data-testid="vault-remove-confirm-ok"]').trigger('click');
    await flushPromises();
    expect(mRemove).toHaveBeenCalledWith(7);
    expect(wrapper.find('[data-testid="vault-path-error"]').exists()).toBe(false);
  });

  it('正常启动（system_info 无 lastVaultUnavailable）不显示失效提示', async () => {
    vi.mocked(systemInfo).mockResolvedValueOnce({
      platform: 'win32', arch: 'x86_64', version: '0.1.0', lastVaultUnavailable: null,
    });
    const { wrapper } = mountList();
    await flushPromises();
    expect(wrapper.find('[data-testid="vault-path-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="vault-relocate"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="vault-remove"]').exists()).toBe(false);
  });

  it('空列表给出引导文案', async () => {
    mList.mockResolvedValue([]);
    const { wrapper } = mountList();
    await flushPromises();
    expect(wrapper.find('[data-testid="vault-empty"]').exists()).toBe(true);
  });
});
