//! 回收站恢复（M7 FR-TRASH-04/05）：不覆盖任何已有路径，只移动实体并追加清单终态。
use crate::error::AppError;
use crate::file_ops::ensure_writable;
use crate::path_guard::PathGuard;
use crate::trash_list::safe_trash_abs;
use crate::trash_manifest::{append_restore, read_manifest};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

/// PRD §5.3.8.1 的 `RestoreConflictPolicy`（IPC 层负责反序列化三态）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestorePolicy {
    Fail,
    RenameNew,
    TargetDir(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub rel_path: String,
    pub renamed: bool,
}

fn split_name(name: &str, is_dir: bool) -> (String, Option<String>) {
    if is_dir {
        return (name.to_string(), None);
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            (stem.to_string(), Some(ext.to_string()))
        }
        _ => (name.to_string(), None),
    }
}

fn joined(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn available_rename(guard: &PathGuard, rel: &str, is_dir: bool) -> Result<String, AppError> {
    let (parent, name) = match rel.rsplit_once('/') {
        Some((parent, name)) => (parent, name),
        None => ("", rel),
    };
    let (stem, ext) = split_name(name, is_dir);
    for n in 1..=9999u32 {
        let candidate = match &ext {
            Some(ext) => format!("{stem} {n}.{ext}"),
            None => format!("{stem} {n}"),
        };
        let candidate_rel = joined(parent, &candidate);
        if !guard.resolve(&candidate_rel)?.exists() {
            return Ok(candidate_rel);
        }
    }
    Err(AppError::FileExists(format!("{rel} 的可选新名已用尽")))
}

fn conflict(original: &str, target: &str) -> AppError {
    AppError::TrashRestoreConflict {
        original_rel_path: original.to_string(),
        target_rel_path: target.to_string(),
    }
}

fn target_for(
    guard: &PathGuard,
    original: &str,
    is_dir: bool,
    policy: &RestorePolicy,
) -> Result<(String, PathBuf, bool), AppError> {
    let original_abs = guard.resolve_write(original)?;
    match policy {
        RestorePolicy::Fail => {
            if original_abs.exists() {
                return Err(conflict(original, original));
            }
            Ok((original.to_string(), original_abs, false))
        }
        RestorePolicy::RenameNew => {
            if !original_abs.exists() {
                return Ok((original.to_string(), original_abs, false));
            }
            let rel = available_rename(guard, original, is_dir)?;
            let abs = guard.resolve_write(&rel)?;
            Ok((rel, abs, true))
        }
        RestorePolicy::TargetDir(dir) => {
            let dir_norm = dir.replace('\\', "/");
            let dir_norm = dir_norm.trim_matches('/');
            // P1-06：恢复也是写入面 —— .knowlpad/.obsidian/.git 等受保护目录一律拒绝（与写操作同一规则）。
            ensure_writable(dir_norm)?;
            let dir_abs = if dir_norm.is_empty() {
                guard.canonical_root().to_path_buf()
            } else {
                guard.resolve_write(dir_norm)?
            };
            if !dir_abs.is_dir() {
                return Err(AppError::FileNotFound(format!(
                    "目标目录不存在：{dir_norm}"
                )));
            }
            let name = original
                .rsplit('/')
                .next()
                .filter(|name| !name.is_empty())
                .ok_or_else(|| AppError::FileNotFound(original.to_string()))?;
            let target_rel = joined(dir_norm, name);
            let target_abs = guard.resolve_write(&target_rel)?;
            if target_abs.exists() {
                return Err(conflict(original, &target_rel));
            }
            Ok((target_rel, target_abs, false))
        }
    }
}

/// 按已裁定的冲突三态恢复一项：先确认目标自由 → rename → 追加 `restore` 终态。
pub fn restore_trash(
    root: &Path,
    id: &str,
    policy: &RestorePolicy,
) -> Result<RestoreResult, AppError> {
    let state = read_manifest(root)?;
    let rec = state
        .items
        .get(id)
        .ok_or_else(|| AppError::FileNotFound("回收站中没有这个条目".to_string()))?
        .clone();
    let trash_abs = safe_trash_abs(root, &rec).ok_or(AppError::PathOutsideVault)?;
    if !trash_abs.exists() {
        return Err(AppError::FileNotFound(rec.original_rel_path.clone()));
    }
    let guard = PathGuard::new(root)?;
    let (target_rel, target_abs, renamed) =
        target_for(&guard, &rec.original_rel_path, rec.is_dir, policy)?;
    if let Some(parent) = target_abs.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&trash_abs, &target_abs)?;
    if let Err(err) = append_restore(root, id) {
        let _ = fs::rename(&target_abs, &trash_abs);
        return Err(err);
    }
    Ok(RestoreResult {
        rel_path: target_rel.replace('\\', "/"),
        renamed,
    })
}

#[cfg(test)]
#[path = "trash_restore_tests.rs"]
mod tests;
