//! 回收站彻底删除 / 清空 / 过期清理（M7 FR-TRASH-06/07/08）。
use crate::error::AppError;
use crate::trash_list::safe_trash_abs;
use crate::trash_manifest::{append_purge, read_manifest, TrashRecord};
use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmptyResult {
    pub deleted_count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub deleted_count: u64,
    pub kept_count: u64,
}

fn purge_entity(root: &Path, rec: &TrashRecord) -> Result<(), AppError> {
    let path = safe_trash_abs(root, rec).ok_or(AppError::PathOutsideVault)?;
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::PathEscapeDeny);
        }
        if meta.is_dir() {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
    }
    append_purge(root, &rec.id)?;
    Ok(())
}

/// `trash_delete_permanent`：只接受清单里已提交的 trash_id，绝不按前端任意路径删盘。
pub fn delete_permanently(root: &Path, id: &str) -> Result<(), AppError> {
    let state = read_manifest(root)?;
    let rec = state
        .items
        .get(id)
        .ok_or_else(|| AppError::FileNotFound("回收站中没有这个条目".to_string()))?;
    purge_entity(root, rec)
}

/// `trash_empty`：清空全部已提交项；空回收站幂等。
pub fn empty_trash(root: &Path) -> Result<EmptyResult, AppError> {
    let state = read_manifest(root)?;
    let count = state.items.len() as u64;
    for rec in state.items.values() {
        purge_entity(root, rec)?;
    }
    Ok(EmptyResult {
        deleted_count: count,
    })
}

/// `trash_cleanup_expired`：`now_ms` 可注入；删除已超过 `days` 天的项，其余保留。
pub fn cleanup_expired(root: &Path, now_ms: i64, days: u32) -> Result<CleanupResult, AppError> {
    let state = read_manifest(root)?;
    let threshold = i64::from(days).saturating_mul(86_400_000);
    let mut deleted_count = 0u64;
    let mut kept_count = 0u64;
    for rec in state.items.values() {
        let age = now_ms.saturating_sub(rec.deleted_at_ms);
        if age > threshold {
            purge_entity(root, rec)?;
            deleted_count += 1;
        } else {
            kept_count += 1;
        }
    }
    Ok(CleanupResult {
        deleted_count,
        kept_count,
    })
}
