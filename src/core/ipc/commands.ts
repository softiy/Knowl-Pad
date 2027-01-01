import { call, callVoid } from './client';

export interface VaultSummary {
  id: number;
  absPath: string;
  displayName: string;
  /** 最近打开时间（毫秒时间戳） */
  lastOpened?: number;
  /** 是否置顶 */
  pinned?: boolean;
}

export interface WriteResult {
  relPath: string;
  newMtime: number;
}

export const ping = (): Promise<string> => call<string>('ping');

export const vaultList = (): Promise<VaultSummary[]> => call<VaultSummary[]>('vault_list');

export const noteRead = (relPath: string): Promise<NoteContent> => call<NoteContent>('note_read', { args: { relPath } });

/** 文件树（**单层**）：parentRelPath 缺省为 Vault 根 */
export const fileTree = (parentRelPath?: string, includeHidden?: boolean): Promise<FileNode[]> =>
  call<FileNode[]>('file_tree', { args: { parentRelPath, includeHidden } });

/** 单层目录列表（懒加载；默认不显示隐藏项） */
export const fileListDir = (relPath: string): Promise<FileNode[]> =>
  call<FileNode[]>('file_list_dir', { args: { relPath } });

/** 文件/目录元信息 */
export const fileStat = (relPath: string): Promise<FileStat> =>
  call<FileStat>('file_stat', { args: { relPath } });

/** 文件名合法性校验（FR-FILE-12） */
export const fileValidateName = (name: string): Promise<ValidationResult> =>
  call<ValidationResult>('file_validate_name', { args: { name } });

/**
 * 写入笔记（原子写 + 冲突检测）。
 *
 * `backupExisting`（AC-EDITOR-03 / P1-06）：为 true 时后端先把**当前磁盘原文件**备份到
 * `.knowlpad/backup/conflict-<timestamp>/` 再覆盖；备份失败则拒绝覆盖并返回错误。
 * 缺省不传 = 旧调用行为不变（不产生备份）。只在需要时传第 4 参，避免改变既有 3 参调用形状。
 */
export const noteWrite = (
  relPath: string,
  content: string,
  baseMtime?: number,
  backupExisting?: boolean,
): Promise<WriteResult> =>
  call<WriteResult>('note_write', { args: { relPath, content, baseMtime, backupExisting } });

/** 新建笔记（FR-FILE-10/13）；onConflict 缺省为 cancel（最安全，R-07 不静默覆盖） */
export const noteCreate = (
  relPath: string,
  content = '',
  onConflict?: ConflictPolicy,
): Promise<WriteResult> => call<WriteResult>('note_create', { args: { relPath, content, onConflict } });

/** 新建文件夹（FR-FILE-11：支持 a/b/c 多级一次创建） */
export const folderCreate = (relPath: string): Promise<void> =>
  callVoid('folder_create', { args: { relPath } });

/** 重命名（**不含链接改写**，改写属 M4） */
export const fileRename = (
  from: string,
  to: string,
  onConflict?: ConflictPolicy,
): Promise<RenameResult> => call<RenameResult>('file_rename', { args: { from, to, onConflict } });

/** 移动（与重命名同一实现，跨目录即移动） */
export const fileMove = (
  from: string,
  to: string,
  onConflict?: ConflictPolicy,
): Promise<RenameResult> => call<RenameResult>('file_move', { args: { from, to, onConflict } });

/** 删除 = 软删除（移入回收站，FR-FILE-30；完整回收站流程属 M7） */
export const fileDelete = (relPath: string, recursive = false): Promise<DeleteResult> =>
  call<DeleteResult>('file_delete', { args: { relPath, recursive } });

/** 在系统文件管理器中显示（opener 插件仅 Rust 侧调用） */
export const fileReveal = (relPath: string): Promise<void> =>
  callVoid('file_reveal', { args: { relPath } });

export const vaultClose = (): Promise<void> => callVoid('vault_close');

export interface VaultInfo {
  root: string;
  /** 显示名（默认取目录名，可被用户重命名） */
  displayName: string;
  /** 全局库中的注册 id（全局库不可用时为 undefined） */
  vaultId?: number;
  caseInsensitiveFs: boolean;
}

export interface IndexStatus {
  indexDir: string;
  indexDb: string;
  ready: boolean;
  /** 索引库 schema 版本（未就绪时为 undefined） */
  schemaVersion?: number;
  /** 索引签名摘要前 12 位（诊断用） */
  signaturePrefix?: string;
  /**
   * 上次建库时间戳（毫秒）—— **实际语义是最近一次打开索引库/写入元信息的时间**。
   *
   * 后端每次 open 的 bootstrap 都会重写 `built_at`（`storage/index.rs::write_meta`），所以它**不是**
   * 「上次全量构建完成时间」，不能单独用来判断是否发生了重建（DEBT-63 / PRD D-85：仅文档澄清，
   * 不新增运行时改动）；重建判定看启动日志、签名是否 matched 与实体统计。字段名保持兼容，不改契约。
   */
  builtAt?: number;
  /**
   * **最近一次索引的非致命警告**（PRD §5.3.7 / 勘误 D-46；对应 SEC-03 的"超限跳过要记录警告"）。
   *
   * 形如 `skip-timeout:<相对路径>` / `skip-oversize:<相对路径>` / `遍历告警:<原因>`。
   * 为什么放在 IndexStatus 而不是事件载荷：`kp://index/completed` 的字段集合由 PRD §5.4 定死
   * （EVT-03，不得新增未定义字段），警告是**可轮询的状态**而非一次性通知。
   */
  warnings?: string[];
}

export const vaultOpen = (absPath: string): Promise<VaultInfo> => call<VaultInfo>('vault_open', { args: { absPath } });

export const indexStatus = (): Promise<IndexStatus> => call<IndexStatus>('index_status');
/** 签名字段视图（PRD §5.3.7 的 SignatureInfo）。 */
export interface SignatureParts {
  schemaVersion: number;
  parserVersion: number;
  tokenizerVersion: string;
  tokenizerDictHash: string;
  vaultRoot: string;
  digest: string;
}

export interface SignatureInfo {
  expected: SignatureParts;
  /** 未建库/未写过时为 null */
  stored: SignatureParts | null;
  matched: boolean;
  reason: string | null;
}

/** 各类实体计数（设置页展示用）。 */
export interface IndexStats {
  files: number;
  deletedFiles: number;
  links: number;
  tags: number;
  headings: number;
  blockIds: number;
  ftsRows: number;
}

/** 当前索引签名与磁盘记录的对比（诊断用，FR-SIG-01）。 */
export const indexSignatureGet = (): Promise<SignatureInfo> => call<SignatureInfo>('index_signature_get');

/** 各表实体计数。 */
export const indexStats = (): Promise<IndexStats> => call<IndexStats>('index_stats');

/** `index_rebuild` 的结果（FR-VAULT-09）。 */
export interface IndexRebuildResult {
  indexed: number;
  skipped: number;
  durationMs: number;
  cancelled: boolean;
  warnings: string[];
}

/** 全量重建索引（force=false 时跳过未变更文件）。 */
export const indexRebuild = (force = false): Promise<IndexRebuildResult> =>
  call<IndexRebuildResult>('index_rebuild', { force });

/** 请求取消当前索引（幂等）。 */
export const indexCancel = (): Promise<boolean> => call<boolean>('index_cancel');

/** 新建 Vault（目录不存在时创建，并初始化 .knowlpad/ 与空索引库） */
export const vaultCreate = (absPath: string, name?: string): Promise<VaultInfo> =>
  call<VaultInfo>('vault_create', { args: { absPath, name } });

/** 当前 Vault（未打开时为 null） */
export const vaultCurrent = (): Promise<VaultInfo | null> => call<VaultInfo | null>('vault_current');

/** 从列表移除（仅删注册记录，不删磁盘文件） */
export const vaultRegisterRemove = (vaultId: number): Promise<void> =>
  callVoid('vault_register_remove', { args: { vaultId } });

/** 设置域读取结果（PRD §5.3.9）：键 → JSON 值 */
export interface ValuesResult {
  values: Record<string, unknown>;
}

/** 读取偏好（全局库；keys 缺省表示全部） */
export const preferenceGet = (keys?: string[]): Promise<ValuesResult> =>
  call<ValuesResult>('preference_get', { args: { keys } });

/** 批量写入偏好（全局库） */
export const preferenceSet = (entries: Record<string, unknown>): Promise<void> =>
  callVoid('preference_set', { args: { entries } });

/** 读取**当前 Vault** 的界面状态（PRD 勘误 D-13 补齐；AC-FILE-08） */
export const vaultStateGet = (keys?: string[]): Promise<ValuesResult> =>
  call<ValuesResult>('vault_state_get', { args: { keys } });

/** 批量写入当前 Vault 的界面状态（界面防抖后调用） */
export const vaultStateSet = (entries: Record<string, unknown>): Promise<void> =>
  callVoid('vault_state_set', { args: { entries } });

/** 置顶 / 取消置顶（FR-VAULT-07；PRD 勘误 D-10 补齐的命令契约） */
export const vaultPin = (vaultId: number, pinned: boolean): Promise<void> =>
  callVoid('vault_pin', { args: { vaultId, pinned } });

/** 修改显示名 */
export const vaultRename = (vaultId: number, displayName: string): Promise<void> =>
  callVoid('vault_rename', { args: { vaultId, displayName } });

/** 路径失效后重新定位 */
export const vaultRelocate = (vaultId: number, newAbsPath: string): Promise<VaultInfo> =>
  call<VaultInfo>('vault_relocate', { args: { vaultId, newAbsPath } });

export interface SystemInfo {
  platform: string;
  arch: string;
  version: string;
  /**
   * **FR-GLOBAL-01 / DEBT-20**：本次启动是否因全局库不可用而重建（正常启动恒 false）。
   * 重建时前端提示一次即可 —— 恢复信息只在启动时产生一次。
   */
  globalDbRebuilt?: boolean;
  /** 原库被保留成的**文件名**（不含目录；未保留时为 undefined）。 */
  globalDbBackup?: string;
  /** 重建原因摘要（中文可读；正常启动为 undefined）。 */
  globalDbReason?: string;
  /** DEBT-41：启动有界等待耗尽后全局库不可用、本次以默认配置继续。 */
  globalDbDegraded?: boolean;
  /** 降级原因（中文可读；正常启动为 undefined）。 */
  globalDbDegradedReason?: string;
  /**
   * **AC-VAULT-02 / FR-VAULT-08**：本次启动恢复上次 Vault 失败（路径失效/打开失败）时的一次性信息。
   * 正常启动为 null/undefined；欢迎页据此**无需用户点击**即显示提示与「重新定位 / 从列表移除」。
   */
  lastVaultUnavailable?: LastVaultUnavailable | null;
}

/** 启动失效 Vault 的契约形状（`system_info.lastVaultUnavailable`）。 */
export interface LastVaultUnavailable {
  /** 注册记录 id（供「重新定位 / 从列表移除」）。 */
  vaultId: number;
  /** 注册的显示名。 */
  name: string;
  /** 注册的绝对路径。 */
  absPath: string;
  /** `path_unavailable`（路径不存在/不可访问）或 `open_failed`（路径存在但打开失败）。 */
  reason: 'path_unavailable' | 'open_failed';
  /** 面向用户的完整提示（含名称与路径；AC-VAULT-02 原文口径）。 */
  message: string;
}

export const systemInfo = (): Promise<SystemInfo> => call<SystemInfo>('system_info');

// ── 文件域契约（M2 目标形状；实现随 PR-2/PR-3 落地）────────────────────────
// 权威定义见 PRD §5.3.2.1；此处仅冻结 TS 侧形状，**不提供未实现的 invoke 封装**。

/** 文件树节点（**单层**返回，作为虚拟滚动数据源） */
export interface FileNode {
  /** Vault 内相对路径，统一 / 分隔 */
  relPath: string;
  name: string;
  isDir: boolean;
  kind: "note" | "attachment" | "other";
  sizeBytes?: number;
  mtimeMs?: number;
  /** 目录：是否含可见子项（决定展开箭头是否显示） */
  hasChildren?: boolean;
}

/** 笔记内容（编辑器加载 + 冲突检测基线） */
export interface NoteContent {
  relPath: string;
  content: string;
  /** 作为 note_write 的 baseMtime（FR-EDITOR-34 冲突检测） */
  mtimeMs: number;
  sizeBytes: number;
}

/** 文件元信息 */
export interface FileStat {
  relPath: string;
  isDir: boolean;
  kind: "note" | "attachment" | "other";
  sizeBytes: number;
  mtimeMs: number;
}

/** 文件名合法性（FR-FILE-12；reason 为中文可操作提示，ERR-02） */
export interface ValidationResult {
  valid: boolean;
  reason?: string;
}

/** 重命名 / 移动结果（不含链接改写，改写属 M4） */
export interface RenameResult {
  from: string;
  to: string;
  newMtimeMs: number;
}

/** 删除结果（软删除 → 回收站；FR-FILE-30） */
export interface DeleteResult {
  relPath: string;
  /** 实际移入回收站的条目数（目录递归时 > 1） */
  trashedCount: number;
}

/** 重名冲突处理策略（FR-FILE-13：覆盖 / 重命名新建 / 取消） */
export type ConflictPolicy = "overwrite" | "renameNew" | "cancel";
