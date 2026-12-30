use crate::commands::paths::{resolve_in, resolve_write_in, root_of};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use kp_domain::error::AppError;
use kp_domain::note_io;
use kp_domain::path_guard::PathGuard;
use kp_domain::vault_paths::{BACKUP_DIR, INTERNAL_DIR};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteReadArgs {
    pub rel_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteWriteArgs {
    pub rel_path: String,
    pub content: String,
    pub base_mtime: Option<i64>,
    /// AC-EDITOR-03：覆盖前把**当前磁盘原文件**备份到
    /// `.knowlpad/backup/conflict-<timestamp>/<相对路径>`。
    /// `#[serde(default)]` 保持旧调用方（不传 `backupExisting`）的行为完全不变：不产生备份、不改变写入语义。
    #[serde(default)]
    pub backup_existing: bool,
}

/// 笔记内容（PRD §5.3.2.1）：正文 + 冲突检测基线。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteContent {
    pub rel_path: String,
    pub content: String,
    /// 作为 note_write 的 baseMtime（FR-EDITOR-34 冲突检测）
    pub mtime_ms: i64,
    pub size_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub rel_path: String,
    pub new_mtime: i64,
}

fn join_error(err: tauri::Error) -> KpError {
    // ERR-02：用户可见文案必须中文可操作；io/运行时的英文原文只进日志（ERR-04）
    tracing::error!(error = %err, "后台任务失败");
    KpError(kp_domain::error::AppError::IoFailure(
        "操作未能完成，后台任务异常。请重试；若持续出现，请重启应用。".to_string(),
    ))
}

const CONFLICT_BACKUP_PREFIX: &str = "conflict-";
/// 同毫秒内并发/连续冲突覆盖时最多尝试的备份目录后缀数（足够覆盖实际输入）。
const MAX_CONFLICT_BACKUP_ATTEMPTS: u32 = 1000;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn backup_error(err: &std::io::Error) -> KpError {
    // ERR-04：底层 io 原文只进日志；用户可见文案中文可操作，并明确「已拒绝覆盖」。
    tracing::warn!(error = %err, "冲突覆盖前备份原文件失败，已拒绝覆盖");
    KpError(AppError::IoFailure(
        "覆盖前备份原文件失败，已取消本次覆盖（你的编辑仍保留在编辑器中）；请检查磁盘空间与 .knowlpad/backup 是否可写后重试。"
            .to_string(),
    ))
}

/// AC-EDITOR-03：把当前磁盘原文件备份到 `.knowlpad/backup/conflict-<stamp>[-N]/<相对路径>`。
///
/// 为什么用 `stamp` 参数而不是内部取当前时间：同毫秒多次覆盖必须能**确定性**验证
/// 「不覆盖已有备份」；生产调用方传 `now_ms()`。
///
/// 纪律：
/// - **不覆盖已有备份**：`create_dir` 抢占新目录（已存在则递增 `-N` 后缀），备份文件用 `create_new` 写入；
/// - **失败即返回 Err**：调用方据此拒绝覆盖目标文件；
/// - 返回备份的相对路径（不含 Vault 绝对路径与正文）。
fn backup_before_conflict_write(root: &Path, path: &Path, stamp: i64) -> Result<String, KpError> {
    let guard = PathGuard::new(root).map_err(KpError)?;
    let rel = path
        .strip_prefix(guard.canonical_root())
        .map_err(|_| KpError(AppError::PathOutsideVault))?
        .to_string_lossy()
        .replace('\\', "/");
    let backup_root = guard.canonical_root().join(INTERNAL_DIR).join(BACKUP_DIR);
    std::fs::create_dir_all(&backup_root).map_err(|err| backup_error(&err))?;
    // 先读原文件再建目录：读失败时不留下空备份目录，目标文件也尚未被写。
    let bytes = std::fs::read(path).map_err(|err| backup_error(&err))?;
    for attempt in 0..MAX_CONFLICT_BACKUP_ATTEMPTS {
        let name = if attempt == 0 {
            format!("{CONFLICT_BACKUP_PREFIX}{stamp}")
        } else {
            format!("{CONFLICT_BACKUP_PREFIX}{stamp}-{attempt}")
        };
        let dir = backup_root.join(&name);
        match std::fs::create_dir(&dir) {
            Ok(()) => {
                let dest = dir.join(&rel);
                let write_result = write_new_backup(&dest, &bytes);
                if let Err(err) = write_result {
                    // 清理本次新建的半成品目录（已有备份目录绝不会被走到这里）。
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err(backup_error(&err));
                }
                return Ok(format!("{INTERNAL_DIR}/{BACKUP_DIR}/{name}/{rel}"));
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(backup_error(&err)),
        }
    }
    Err(KpError(AppError::IoFailure(
        "无法创建冲突备份目录，已取消本次覆盖；请稍后重试。".to_string(),
    )))
}

/// 写入备份文件：`create_new` 保证即使路径意外已存在也绝不覆盖。
fn write_new_backup(dest: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()?;
    Ok(())
}

/// 写入实现（与 Tauri 解耦，便于直接测试真实写盘/备份行为；命令层只做参数搬运）。
///
/// 顺序（AC-EDITOR-03）：解析校验 →（需要时）备份磁盘原文件 → 冲突检测 + 原子写。
/// 备份失败时**直接返回错误，不执行 `write_note`**，目标文件保持原样。
pub(crate) fn note_write_impl(root: &Path, args: NoteWriteArgs) -> Result<WriteResult, KpError> {
    let NoteWriteArgs {
        rel_path,
        content,
        base_mtime,
        backup_existing,
    } = args;
    // P0-01/DEBT-16：写笔记必须与其它写入口同样过受保护目录护栏，且按规范化真实路径判定
    // （`note_read` 的旧检查只在读侧；`note_write` 此前完全没有，且 Windows 8.3 短名可绕过词法检查）。
    kp_domain::file_ops::ensure_writable(&rel_path)?;
    let path = resolve_write_in(root, &rel_path)?;
    if backup_existing && path.is_file() {
        let backup_rel = backup_before_conflict_write(root, &path, now_ms())?;
        // SEC-09：只记「发生过备份」与相对位置，不记正文；Vault 绝对路径不入日志（D-68 Q6）。
        tracing::info!(backup = %backup_rel, "冲突覆盖前已备份原磁盘版本");
    }
    let new_mtime = note_io::write_note(&path, content.as_bytes(), base_mtime).map_err(KpError)?;
    Ok(WriteResult {
        rel_path,
        new_mtime,
    })
}

/// 读取笔记：返回 `NoteContent`（含 `mtimeMs`，编辑器据此做冲突检测）。异步 command + spawn_blocking（R-08）。
#[tauri::command]
pub async fn note_read(
    state: tauri::State<'_, AppState>,
    args: NoteReadArgs,
) -> Result<NoteContent, KpError> {
    let root = root_of(&state)?;
    let rel_path = args.rel_path;
    let rel_for_result = rel_path.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        // M3 复核 M3-6 / DEBT-16 残余：写笔记此前**绕过**受保护目录护栏
        // （四个 file_ops 写入口都调 ensure_writable，只有这里没有）。
        kp_domain::file_ops::ensure_writable(&rel_path)?;
        let path = resolve_in(&root, &rel_path)?;
        let bytes = note_io::read_note(&path)?;
        let content = String::from_utf8(bytes).map_err(|err| {
            // ERR-02：不把 io/编码库的英文原文透给用户
            tracing::warn!(error = %err, "笔记不是有效 UTF-8");
            KpError(kp_domain::error::AppError::IoFailure(
                "该文件不是有效的 UTF-8 文本，可能不是 Markdown 笔记或已损坏；请用外部编辑器确认编码"
                    .to_string(),
            ))
        })?;
        let mtime_ms = note_io::mtime_ms(&path).map_err(KpError)?;
        let size_bytes = std::fs::metadata(&path)
            .map_err(|err| KpError(kp_domain::error::AppError::from(err)))?
            .len();
        Ok::<NoteContent, KpError>(NoteContent {
            rel_path: rel_for_result,
            content,
            mtime_ms,
            size_bytes,
        })
    });
    task.await.map_err(join_error)?
}

/// 写入笔记：冲突检测与原子写入均在线程池执行，IPC 线程只做参数搬运。
#[tauri::command]
pub async fn note_write(
    state: tauri::State<'_, AppState>,
    args: NoteWriteArgs,
) -> Result<WriteResult, KpError> {
    let root = root_of(&state)?;
    let task = tauri::async_runtime::spawn_blocking(move || note_write_impl(&root, args));
    task.await.map_err(join_error)?
}

#[cfg(test)]
#[path = "note_tests.rs"]
mod tests;
