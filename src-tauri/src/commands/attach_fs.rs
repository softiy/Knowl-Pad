//! 附件落盘的纯文件逻辑（M6 批次 4）：target_dir 校验 / 同名自动编号 / 原子写 / 魔数。
//!
//! `attachment_import` 的 source 是用户授权的外部路径（SEC-02 明示例外）；写入始终只落在
//! Vault 内经 PathGuard 校验的 target_dir 下。

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::commands::attach_view::ImportResult;
use kp_domain::error::AppError;
use kp_domain::file_ops::ensure_writable;
use kp_domain::note_io;
use kp_domain::path_guard::{validate_segment, PathGuard};

pub(crate) const DEFAULT_ATTACHMENT_DIR: &str = "attachments";
pub(crate) const MAX_PASTE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConflictOn {
    RenameNew,
    Cancel,
}

pub(crate) fn parse_on_conflict(raw: Option<&str>) -> Result<ConflictOn, AppError> {
    match raw.unwrap_or("renameNew") {
        "" | "renameNew" => Ok(ConflictOn::RenameNew),
        "cancel" => Ok(ConflictOn::Cancel),
        "overwrite" => Err(AppError::FileExists(
            "同名附件不得覆盖，必须自动编号".into(),
        )),
        other => Err(AppError::IoFailure(format!("未知的冲突处理方式：{other}"))),
    }
}

fn normalize_target_dir(raw: Option<&str>) -> Result<String, AppError> {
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
pub(crate) fn resolve_target_dir(root: &Path, raw: Option<&str>) -> Result<PathBuf, AppError> {
    let rel = normalize_target_dir(raw)?;
    let guard = PathGuard::new(root)?;
    let abs = if rel.is_empty() {
        guard.canonical_root().to_path_buf()
    } else {
        guard.resolve(&rel)?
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

fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

fn split_stem_ext(name: &str) -> (String, String) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem.to_string(), ext.to_string()),
        _ => (name.to_string(), String::new()),
    }
}

fn candidate_path(
    guard: &PathGuard,
    dir_rel: &str,
    name: &str,
) -> Result<(PathBuf, String), AppError> {
    let rel = join_rel(dir_rel, name);
    let abs = guard.resolve(&rel)?;
    Ok((abs, rel))
}

/// 以 `create_new` 占位写入：同名并发时只有一个线程能成功，另一个必须继续找编号（FR-ATTACH-05）。
fn create_new_file(abs: &Path, rel: &str, bytes: &[u8]) -> Result<bool, AppError> {
    let mut file = match OpenOptions::new().write(true).create_new(true).open(abs) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(err) => return Err(AppError::io_at(rel, &err)),
    };
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    if let Err(err) = written {
        drop(file);
        let _ = std::fs::remove_file(abs);
        return Err(AppError::io_at(rel, &err));
    }
    Ok(true)
}

/// 选一个**不存在**的目标并原子占位写入；已有同名时按 FR-ATTACH-05 追加 ` 1`、` 2`…，绝不覆盖。
pub(crate) fn write_new_attachment(
    root: &Path,
    raw_dir: Option<&str>,
    name: &str,
    bytes: &[u8],
    on_conflict: ConflictOn,
) -> Result<ImportResult, AppError> {
    validate_segment(name)?;
    let dir_rel = normalize_target_dir(raw_dir)?;
    let _ = resolve_target_dir(root, raw_dir)?; // 确保目录存在并校验
    let guard = PathGuard::new(root)?;
    let (stem, ext) = split_stem_ext(name);
    for i in 0..=9999u32 {
        let candidate = if i == 0 {
            name.to_string()
        } else if ext.is_empty() {
            format!("{stem} {i}")
        } else {
            format!("{stem} {i}.{ext}")
        };
        let (abs, rel) = candidate_path(&guard, &dir_rel, &candidate)?;
        if create_new_file(&abs, &rel, bytes)? {
            let mtime_ms = note_io::mtime_ms(&abs)?;
            let final_name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            return Ok(ImportResult {
                rel_path: rel,
                name: final_name,
                size_bytes: bytes.len() as u64,
                mtime_ms,
                renamed: i > 0,
            });
        }
        if i == 0 && on_conflict == ConflictOn::Cancel {
            return Err(AppError::FileExists(rel));
        }
    }
    Err(AppError::FileExists(format!("{name} 的可选名称已用尽")))
}

pub(crate) fn import_source(
    root: &Path,
    source: &str,
    target_dir: Option<&str>,
    on_conflict: Option<&str>,
) -> Result<ImportResult, AppError> {
    let policy = parse_on_conflict(on_conflict)?;
    let src = Path::new(source);
    let meta = std::fs::metadata(src).map_err(|e| AppError::io_at(source, &e))?;
    if !meta.is_file() {
        return Err(AppError::IoFailure("只能导入文件，不能导入文件夹".into()));
    }
    let name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.is_empty() {
        return Err(AppError::InvalidFilename("源文件没有文件名".into()));
    }
    let bytes = std::fs::read(src).map_err(|e| AppError::io_at(source, &e))?;
    write_new_attachment(root, target_dir, &name, &bytes, policy)
}

pub(crate) fn is_known_image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp")
}

/// 用魔数确认粘贴内容与扩展名匹配；文件头不足以证明是图片即可拒绝。
pub(crate) fn image_magic_matches(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "jpg" | "jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        "bmp" => bytes.starts_with(b"BM"),
        _ => false,
    }
}

pub(crate) fn decode_paste_image(
    ext: &str,
    bytes_b64: &str,
) -> Result<(String, Vec<u8>), AppError> {
    let ext = ext.trim().trim_start_matches('.').to_lowercase();
    if !is_known_image_ext(&ext) {
        return Err(AppError::IoFailure(
            "仅支持 png/jpg/jpeg/gif/webp/bmp 图片".into(),
        ));
    }
    if bytes_b64.len() > MAX_PASTE_BYTES * 4 / 3 + 128 {
        return Err(AppError::IoFailure("粘贴的图片过大".into()));
    }
    use base64::Engine as _;
    let raw = bytes_b64.trim();
    let b64 = raw.rsplit_once("base64,").map(|(_, v)| v).unwrap_or(raw);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|_| AppError::IoFailure("剪贴板图片数据无法解码".into()))?;
    if bytes.len() > MAX_PASTE_BYTES {
        return Err(AppError::IoFailure("粘贴的图片过大".into()));
    }
    if !image_magic_matches(&ext, &bytes) {
        return Err(AppError::IoFailure("图片内容与扩展名不匹配".into()));
    }
    Ok((ext, bytes))
}

/// 文件名用 Unix 毫秒时间戳，无冒号（跨平台合法）；同毫秒冲突由自动编号处理。
pub(crate) fn pasted_image_name(ext: &str) -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    format!("Pasted image {ms}.{ext}")
}
