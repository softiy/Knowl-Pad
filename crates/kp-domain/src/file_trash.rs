//! 备份与回收站的**存储机制**（FR-TRASH-02/12、NFR-REL-05、AC-FILE-04）。
//!
//! M7 D-68：清单是 JSONL 追加日志，移动前先记 intent；没有追加成功不得移动实体。
use crate::error::AppError;
use crate::path_guard::PathGuard;
use crate::trash_manifest::{append_abort, append_commit, append_intent, TrashRecord};
use crate::vault_paths::{BACKUP_DIR, INTERNAL_DIR, TRASH_DIR};
use std::hash::{BuildHasher, Hash, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub const BACKUP_KEEP_DEFAULT: usize = 10;

static SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn backup_existing(
    guard: &PathGuard,
    abs: &Path,
    rel: &str,
    stamp: i64,
) -> Result<String, AppError> {
    let dir = format!("{INTERNAL_DIR}/{BACKUP_DIR}/{stamp}");
    let target = guard
        .canonical_root()
        .join(INTERNAL_DIR)
        .join(BACKUP_DIR)
        .join(stamp.to_string())
        .join(rel);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::copy(abs, &target)?;
    // 域层不引日志依赖：把备份位置作为事实返回，由命令边界记录（SEC-09：只记路径，不记正文）
    Ok(format!("{dir}/{}", normalize_rel(rel)))
}

/// 备份保留策略（NFR-REL-05）：按时间戳淘汰旧目录，保留最近 `keep` 次；**最新一次永不淘汰**。
pub fn prune_backups(root: &Path, keep: usize) -> Result<usize, AppError> {
    let dir = root.join(INTERNAL_DIR).join(BACKUP_DIR);
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut stamps: Vec<String> = std::fs::read_dir(&dir)?
        .flatten()
        .filter(|entry| entry.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    stamps.sort();
    let keep = keep.max(1);
    let mut removed = 0usize;
    while stamps.len() > keep {
        let victim = stamps.remove(0);
        std::fs::remove_dir_all(dir.join(&victim))?;
        removed += 1;
    }
    Ok(removed)
}

/// 时间戳 + 随机串 + 原文件名，避免同毫秒/同名冲突（FR-TRASH-02）。
pub(crate) fn random_suffix() -> String {
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    now_ms().hash(&mut hasher);
    SEQ.fetch_add(1, Ordering::Relaxed).hash(&mut hasher);
    std::process::id().hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn rollback_commit_failure(
    root: &Path,
    original_abs: &Path,
    trash_abs: &Path,
    id: &str,
    append_err: AppError,
) -> Result<String, AppError> {
    match std::fs::rename(trash_abs, original_abs) {
        Ok(()) => {
            let _ = append_abort(root, id);
            Err(AppError::IoFailure(format!(
                "回收站清单写入失败，已回滚删除（未删除任何文件）：{append_err}"
            )))
        }
        Err(back) => Err(AppError::IoFailure(format!(
            "回收站清单写入失败，且回滚删除也失败（{back}）：原路径的实体现在位于回收站目录但尚未提交，请手动移回后再重试"
        ))),
    }
}

/// 把实体移入回收站并登记追加日志，返回回收站内相对路径。
///
/// 顺序固定：intent 追加并 fsync → rename → commit 追加并 fsync。任何一步失败都不会
/// 留下「文件已从原位置消失、而清单里没有可恢复记录」。
pub fn move_to_trash(
    root: &Path,
    abs: &Path,
    rel_path: &str,
    is_dir: bool,
) -> Result<String, AppError> {
    let stamp = now_ms();
    let month = yyyy_mm(stamp);
    let trash_dir = root.join(INTERNAL_DIR).join(TRASH_DIR).join(&month);
    std::fs::create_dir_all(&trash_dir)?;
    let original_name = abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".to_string());
    let id = format!("{stamp}-{}", random_suffix());
    let stored_name = format!("{id}-{original_name}");
    let trash_abs = trash_dir.join(&stored_name);
    let trash_rel = format!("{INTERNAL_DIR}/{TRASH_DIR}/{month}/{stored_name}");
    if trash_abs.exists() {
        return Err(AppError::IoFailure(
            "回收站目标名已存在，请重试（未移动任何文件）".to_string(),
        ));
    }
    let record = TrashRecord {
        id: id.clone(),
        original_rel_path: normalize_rel(rel_path),
        is_dir,
        deleted_at_ms: stamp,
        trash_rel_path: trash_rel.clone(),
        batch: false,
    };
    if let Err(err) = append_intent(root, &record) {
        return Err(AppError::IoFailure(format!(
            "回收站清单写入失败，未移动任何文件：{err}"
        )));
    }
    if let Err(err) = std::fs::rename(abs, &trash_abs) {
        let _ = append_abort(root, &id);
        return Err(err.into());
    }
    if let Err(err) = append_commit(root, &id) {
        return rollback_commit_failure(root, abs, &trash_abs, &id, err);
    }
    Ok(trash_rel)
}

/// 当前时间戳（毫秒）。回收站清单的 `deletedAtMs` 用它。
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn normalize_rel(rel: &str) -> String {
    rel.replace('\\', "/")
}

/// 把毫秒时间戳格式化为 `yyyy-MM`（UTC；不引入时间库，用标准民用历算法）。
pub(crate) fn yyyy_mm(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let (year, month) = civil_from_days(days);
    format!("{year:04}-{month:02}")
}

/// Howard Hinnant 的 days → (year, month) 算法（只取年月）。
fn civil_from_days(days: i64) -> (i64, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if month <= 2 { y + 1 } else { y };
    (year, month)
}
