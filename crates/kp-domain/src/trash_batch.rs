//! 可取消批删除（M7 FR-TRASH-10 / D-68）：逐项移入一个顶层 TrashRecord；中途取消逐项恢复。
use crate::error::AppError;
use crate::file_ops::{self, ensure_writable, DeleteOutcome};
use crate::file_trash::{normalize_rel, now_ms, random_suffix, yyyy_mm};
use crate::path_guard::PathGuard;
use crate::trash_batch_rollback::{collect, failure_after_rollback, Planned};
use crate::trash_manifest::{append_commit, append_intent, TrashRecord};
use crate::vault_paths::{INTERNAL_DIR, TRASH_DIR};
use std::fs;
use std::path::Path;

pub use crate::trash_batch_rollback::BatchPhase;

fn apply_entry(original: &Path, trash: &Path, p: &Planned) -> std::io::Result<()> {
    let dst = trash.join(&p.rel);
    if p.is_dir {
        return fs::create_dir_all(dst);
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(original.join(&p.rel), dst)
}

/// 公开命令可能被误传单文件；仍走同一取消闸，不能绕过 Gate 直接删。
fn delete_file_via_gate(
    root: &Path,
    rel_path: &str,
    recursive: bool,
    on_progress: &mut dyn FnMut(BatchPhase, u64, u64),
    is_cancelled: &dyn Fn() -> bool,
    try_seal_commit: &dyn Fn() -> bool,
) -> Result<DeleteOutcome, AppError> {
    on_progress(BatchPhase::Moving, 0, 1);
    if is_cancelled() || !try_seal_commit() {
        return Err(AppError::Cancelled);
    }
    let outcome = file_ops::delete_path(root, rel_path, recursive)?;
    on_progress(BatchPhase::Moving, 1, 1);
    Ok(outcome)
}

/// 可取消批删除：先写顶层 intent，再逐项移入；任一步失败或取消都回滚已移项后才返回。
#[allow(clippy::too_many_lines)] // 103/100；拆 helper 后仍差 3 行，保留同一取消/提交协议的可读性
pub fn delete_batch(
    root: &Path,
    rel_path: &str,
    recursive: bool,
    on_progress: &mut dyn FnMut(BatchPhase, u64, u64),
    is_cancelled: &dyn Fn() -> bool,
    try_seal_commit: &dyn Fn() -> bool,
) -> Result<DeleteOutcome, AppError> {
    ensure_writable(rel_path)?;
    let guard = PathGuard::new(root)?;
    let original = guard.resolve_write(rel_path)?;
    if !original.exists() {
        return Err(AppError::FileNotFound(rel_path.to_string()));
    }
    if !original.is_dir() {
        return delete_file_via_gate(
            root,
            rel_path,
            recursive,
            on_progress,
            is_cancelled,
            try_seal_commit,
        );
    }
    if !recursive && fs::read_dir(&original)?.next().is_some() {
        return Err(AppError::FileExists(format!(
            "{rel_path} 不是空文件夹，需要确认递归删除"
        )));
    }
    let mut entries = Vec::new();
    collect(&original, "", &mut entries)?;
    let total = entries.len() as u64;
    let stamp = now_ms();
    let month = yyyy_mm(stamp);
    let original_name = original
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".to_string());
    let id = format!("{stamp}-{}", random_suffix());
    let stored_name = format!("{id}-{original_name}");
    let trash = root
        .join(INTERNAL_DIR)
        .join(TRASH_DIR)
        .join(&month)
        .join(&stored_name);
    let trash_rel = format!("{INTERNAL_DIR}/{TRASH_DIR}/{month}/{stored_name}");
    let record = TrashRecord {
        id: id.clone(),
        original_rel_path: normalize_rel(rel_path),
        is_dir: true,
        deleted_at_ms: stamp,
        trash_rel_path: trash_rel.clone(),
        batch: true,
    };
    if let Err(err) = append_intent(root, &record) {
        return Err(AppError::IoFailure(format!(
            "回收站清单写入失败，未移动任何文件：{err}"
        )));
    }
    let mut processed = Vec::new();
    let mut failure: Option<AppError> = None;
    on_progress(BatchPhase::Moving, 0, total);
    if let Err(err) = fs::create_dir_all(&trash) {
        failure = Some(err.into());
    } else {
        for p in &entries {
            if is_cancelled() {
                failure = Some(AppError::Cancelled);
                break;
            }
            if let Err(err) = apply_entry(&original, &trash, p) {
                failure = Some(err.into());
                break;
            }
            processed.push(p.clone());
            on_progress(BatchPhase::Moving, processed.len() as u64, total);
        }
    }
    if failure.is_none() && is_cancelled() {
        failure = Some(AppError::Cancelled);
    }
    if failure.is_none() && !try_seal_commit() {
        failure = Some(AppError::Cancelled);
    }
    if failure.is_none() {
        if let Err(err) = fs::remove_dir_all(&original) {
            failure = Some(err.into());
        }
    }
    if failure.is_none() {
        if let Err(err) = append_commit(root, &id) {
            failure = Some(err);
        }
    }
    if let Some(err) = failure {
        return Err(failure_after_rollback(
            root,
            &original,
            &trash,
            &id,
            &processed,
            total,
            err,
            on_progress,
        ));
    }
    Ok(DeleteOutcome {
        rel_path: normalize_rel(rel_path),
        trashed_count: total,
        trash_rel_path: trash_rel,
    })
}
