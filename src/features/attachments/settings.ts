//! 读取/写入 Vault 级附件设置（FR-ATTACH-02 / FR-SET-04；键写 vault_state，不是全局 preference）。
import { vaultStateGet, vaultStateSet } from '@core/ipc/commands';
import {
  ATTACHMENT_DIR_KEY, ATTACHMENT_POLICY_KEY, DEFAULT_ATTACHMENT_DIR, DEFAULT_ATTACHMENT_POLICY,
  normalizeAttachmentDir, normalizeAttachmentPolicy, type AttachmentPolicy,
} from './logic';

export interface AttachmentSettings {
  policy: AttachmentPolicy;
  dir: string;
}

export async function loadAttachmentSettings(): Promise<AttachmentSettings> {
  try {
    const out = await vaultStateGet([ATTACHMENT_POLICY_KEY, ATTACHMENT_DIR_KEY]);
    return {
      policy: normalizeAttachmentPolicy(out.values[ATTACHMENT_POLICY_KEY]),
      dir: normalizeAttachmentDir(out.values[ATTACHMENT_DIR_KEY]),
    };
  } catch (err) {
    console.warn('附件设置读取失败，使用默认值', err instanceof Error ? err.message : String(err));
    return { policy: DEFAULT_ATTACHMENT_POLICY, dir: DEFAULT_ATTACHMENT_DIR };
  }
}

export async function saveAttachmentSettings(next: AttachmentSettings): Promise<void> {
  await vaultStateSet({ [ATTACHMENT_POLICY_KEY]: next.policy, [ATTACHMENT_DIR_KEY]: normalizeAttachmentDir(next.dir) });
}
