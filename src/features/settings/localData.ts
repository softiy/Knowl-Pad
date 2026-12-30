/** FR-SIG-04：本地数据重置完成后的前端通知（布局层可监听以刷新文件树 / 关闭回收站视图）。 */
import type { VaultInfo } from '@core/ipc/commands';

export const INTERNAL_DATA_RESET_EVENT = 'kp-internal-data-reset';

export function emitInternalDataReset(info: VaultInfo): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<VaultInfo>(INTERNAL_DATA_RESET_EVENT, { detail: info }));
}
