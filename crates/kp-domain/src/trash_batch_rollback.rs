//! 批删除的逐项回滚与中断恢复（从 trash_batch 拆出，CODE-11 文件长度纪律）。
use crate::error::AppError;
use crate::path_guard::PathGuard;
use crate::trash_list::safe_trash_abs;
use crate::trash_manifest::{append_abort, TrashRecord};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchPhase {
    Moving,
    RollingBack,
}

#[derive(Debug, Clone)]
pub(crate) struct Planned {
    pub(crate) rel: String,
    pub(crate) is_dir: bool,
}

pub(crate) fn collect(dir: &Path, prefix: &str, out: &mut Vec<Planned>) -> Result<(), AppError> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let is_dir = entry.file_type()?.is_dir();
        out.push(Planned {
            rel: rel.clone(),
            is_dir,
        });
        if is_dir {
            collect(&entry.path(), &rel, out)?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn rollback_processed(
    root: &Path,
    original: &Path,
    trash: &Path,
    id: &str,
    processed: &[Planned],
    total: u64,
    on_progress: &mut dyn FnMut(BatchPhase, u64, u64),
) -> Result<(), AppError> {
    // 顶层的空目录不在 processed 里；提交阶段 remove_dir_all 后也必须由回滚重建它。
    fs::create_dir_all(original)?;
    on_progress(BatchPhase::RollingBack, 0, total);
    let mut done = 0u64;
    for p in processed.iter().rev() {
        let from = trash.join(&p.rel);
        let to = original.join(&p.rel);
        if p.is_dir {
            // 提交阶段会先 remove_dir_all(original)，回滚必须能把已移走的空目录也重建。
            fs::create_dir_all(&to)?;
            if from.exists() {
                fs::remove_dir(&from)?;
            }
        } else {
            if to.exists() {
                return Err(AppError::FileExists(to.to_string_lossy().to_string()));
            }
            if let Some(parent) = to.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::rename(&from, &to)?;
        }
        done += 1;
        on_progress(BatchPhase::RollingBack, done, total);
    }
    if trash.exists() {
        fs::remove_dir_all(trash)?;
    }
    append_abort(root, id)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn failure_after_rollback(
    root: &Path,
    original: &Path,
    trash: &Path,
    id: &str,
    processed: &[Planned],
    total: u64,
    err: AppError,
    on_progress: &mut dyn FnMut(BatchPhase, u64, u64),
) -> AppError {
    match rollback_processed(root, original, trash, id, processed, total, on_progress) {
        Ok(()) => err,
        Err(rb) => AppError::IoFailure(format!("批删除失败，且回滚失败：{err}；{rb}")),
    }
}

/// 启动恢复：把崩溃留下的半批目录从 trash 逐项移回原处并追加 abort。
pub(crate) fn rollback_partial_batch(root: &Path, rec: &TrashRecord) -> Result<(), AppError> {
    let guard = PathGuard::new(root)?;
    let original = guard.resolve_write(&rec.original_rel_path)?;
    let trash = safe_trash_abs(root, rec).ok_or(AppError::PathOutsideVault)?;
    let mut entries = Vec::new();
    collect(&trash, "", &mut entries)?;
    let total = entries.len() as u64;
    let mut noop = |_: BatchPhase, _: u64, _: u64| {};
    rollback_processed(root, &original, &trash, &rec.id, &entries, total, &mut noop)
}
