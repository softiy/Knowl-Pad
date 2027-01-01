//! 附件落盘的共享支撑（自 attach_fs 拆出，保持单文件低于 CODE-11 警告线）：
//! 大小上限 / 目标目录校验 / 有界读取。attach_fs 通过 #[path] 私有引入，不改 commands/mod.rs。

use std::io::Read;
use std::path::{Path, PathBuf};

use kp_domain::error::AppError;
use kp_domain::file_ops::ensure_writable;
use kp_domain::path_guard::PathGuard;

pub(super) const DEFAULT_ATTACHMENT_DIR: &str = "attachments";
/// 附件单文件大小上限（导入与粘贴共用；20MB，与既有粘贴上限一致，P1-06）。
pub(crate) const MAX_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
/// base64 预检用 usize 形式（由同一上限派生，避免两处漂移）。
pub(crate) const MAX_PASTE_BYTES: usize = MAX_ATTACHMENT_BYTES as usize;

pub(super) fn normalize_target_dir(raw: Option<&str>) -> Result<String, AppError> {
    let input = raw
        .unwrap_or(DEFAULT_ATTACHMENT_DIR)
        .trim()
        .replace('\\', "/");
    if input.starts_with('/') || input.contains(':') {
        return Err(AppError::PathAbsolute);
    }
    let rel = input.trim_matches('/').to_string();
    ensure_writable(&rel)?;
    Ok(rel)
}

/// 解析目标目录（相对 Vault 根）；不存在则创建。空串=根。
pub(super) fn resolve_target_dir(root: &Path, raw: Option<&str>) -> Result<PathBuf, AppError> {
    let rel = normalize_target_dir(raw)?;
    let guard = PathGuard::new(root)?;
    let abs = if rel.is_empty() {
        guard.canonical_root().to_path_buf()
    } else {
        guard.resolve_write(&rel)?
    };
    if abs.exists() {
        if !abs.is_dir() {
            return Err(AppError::FileExists(format!("目标目录不是文件夹：{rel}")));
        }
    } else {
        std::fs::create_dir_all(&abs).map_err(|e| AppError::io_at(&rel, &e))?;
    }
    Ok(abs)
}

/// 附件超限错误：文案明确给出上限值；调用方保证超限时尚未创建任何目标文件。
///
/// **DEBT-54 / D-81**：超限改用 `E_FILE_TOO_LARGE`（`AppError::FileTooLarge`），与 `E_IO_FAILURE` 分开，
/// 前端据此提示「文件超过大小上限」；文案仍带文件名与 20MB 上限。
pub(super) fn too_large(name: &str) -> AppError {
    AppError::FileTooLarge(format!(
        "附件过大：{name} 超过单文件上限 {}MB（未导入）",
        MAX_ATTACHMENT_BYTES / (1024 * 1024)
    ))
}

/// 有界读取源文件：最多读「上限 + 1」字节，超限立刻拒绝，**不会把超大文件整份读入内存**。
pub(crate) fn read_attachment_source(src: &Path, name: &str) -> Result<Vec<u8>, AppError> {
    let file = std::fs::File::open(src).map_err(|e| AppError::io_at(name, &e))?;
    let mut bytes = Vec::new();
    file.take(MAX_ATTACHMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| AppError::io_at(name, &e))?;
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return Err(too_large(name));
    }
    Ok(bytes)
}
