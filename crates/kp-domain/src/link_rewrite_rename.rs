//! 改名/移动的安全校验、路径映射与联合落地（P0-01 / FR-FILE-22）。
//!
//! 安全边界：
//! - 预览与执行前都走 `validate_rename`：PathGuard（越界/穿越/符号链接逃逸）、`ensure_writable`
//!   （禁止改 `.knowlpad`/`.obsidian`/`.git`）、源必须存在、目标必须不存在（拒绝覆盖）、
//!   目录不得移入自身子树、目标父目录必须存在（与 `file_ops::rename_path` 的 Cancel 语义一致）；
//! - 真正改名复用 `file_ops::rename_path(..., ConflictPolicy::Cancel)`（原子、无覆盖）；
//! - 落地顺序固定：先改名 → 再把冻结计划按「改名后当前位置」落地；改写失败由 apply 还原已写文件，
//!   随后撤销改名；回滚则由命令层先恢复链接（当前位置）、再撤销改名。

use std::path::Path;

use crate::error::AppError;
use crate::file_ops::{self, ConflictPolicy};
use crate::link_rewrite_apply::{apply, ApplyReport, FileChange, RewritePlan};
use crate::path_guard::PathGuard;

/// 统一相对路径写法（反斜杠 → 正斜杠，去掉尾部斜杠）；不改变大小写。
pub fn normalize_rel(raw: &str) -> String {
    raw.replace('\\', "/").trim_end_matches('/').to_string()
}

/// 只读校验改名规格：预览与执行前共用，磁盘零改动。
pub fn validate_rename(root: &Path, from: &str, to: &str) -> Result<(), AppError> {
    let from = normalize_rel(from);
    let to = normalize_rel(to);
    file_ops::ensure_writable(&from)?;
    file_ops::ensure_writable(&to)?;
    let guard = PathGuard::new(root)?;
    let src = guard.resolve_write(&from)?;
    if !src.exists() {
        return Err(AppError::FileNotFound(from));
    }
    let dst = guard.resolve_write(&to)?;
    if src.is_dir() && dst.starts_with(&src) {
        return Err(AppError::IoFailure(
            "不能把文件夹移动到它自己的子目录".to_string(),
        ));
    }
    if dst.exists() {
        return Err(AppError::FileExists(to));
    }
    if let Some(parent) = dst.parent() {
        if !parent.is_dir() {
            return Err(AppError::FileNotFound(format!("目标目录不存在：{to}")));
        }
    }
    Ok(())
}

/// 改名后某个旧相对路径的当前位置（目录移动时其下文件整体映射到新目录）。
pub fn map_path_after_rename(rel: &str, from: &str, to: &str) -> String {
    let rel = normalize_rel(rel);
    let from = normalize_rel(from);
    let to = normalize_rel(to);
    if rel == from {
        return to;
    }
    if let Some(rest) = rel.strip_prefix(&format!("{from}/")) {
        return format!("{to}/{rest}");
    }
    // 大小写兜底：Windows 上盘面大小写可能与索引/入参不同；Linux 上 from 大小写不符则源不存在。
    let rel_lower = rel.to_lowercase();
    if rel_lower == from.to_lowercase() {
        return to;
    }
    let prefix = format!("{}/", from.to_lowercase());
    let cut = from.len() + 1;
    if rel_lower.starts_with(&prefix) && rel.len() > from.len() && rel.is_char_boundary(cut) {
        return format!("{to}/{}", &rel[cut..]);
    }
    rel
}

/// 联合落地结果：`modified` 是改名后各待恢复文件的**当前位置**（供 StoredOperation 回滚）。
#[derive(Debug, Clone)]
pub struct RenamedApply {
    pub report: ApplyReport,
    pub new_rel: String,
    pub modified: Vec<String>,
}

fn map_plan_after_rename(plan: &RewritePlan, from: &str, to: &str) -> RewritePlan {
    RewritePlan {
        changes: plan
            .changes
            .iter()
            .map(|c| FileChange {
                rel_path: map_path_after_rename(&c.rel_path, from, to),
                old_content: c.old_content.clone(),
                new_content: c.new_content.clone(),
                hits: c.hits,
            })
            .collect(),
        skipped: plan.skipped.clone(),
    }
}

fn rewrite_failed_after_rename_undone(err: AppError) -> AppError {
    match err {
        // 回滚失败是唯一不能保证用户数据完好的路径：保留专用错误与文件清单，不得降级成普通 IO 失败。
        AppError::RollbackFailed {
            failures,
            backup_dir,
        } => AppError::RollbackFailed {
            failures,
            backup_dir,
        },
        other => AppError::IoFailure(format!("改写失败，已撤销改名并还原所有文件：{other}")),
    }
}

/// **冻结计划 + 改名作为一次原子操作**：校验 → 安全改名 → 对映射后的当前位置应用改写。
///
/// 任一步失败：apply 已把写过的文件还原；这里再撤销改名，保持「磁盘回到操作前」。
pub fn rename_and_apply(
    root: &Path,
    plan: &RewritePlan,
    from_rel: &str,
    to_rel: &str,
    backup_root: &Path,
) -> Result<RenamedApply, AppError> {
    let from = normalize_rel(from_rel);
    let to = normalize_rel(to_rel);
    validate_rename(root, &from, &to)?;
    let outcome = file_ops::rename_path(root, &from, &to, ConflictPolicy::Cancel)?;
    let old_rel = normalize_rel(&outcome.from);
    let new_rel = normalize_rel(&outcome.to);
    let mapped = map_plan_after_rename(plan, &old_rel, &new_rel);
    match apply(root, &mapped, backup_root) {
        Ok(report) => Ok(RenamedApply {
            report,
            modified: mapped.changes.iter().map(|c| c.rel_path.clone()).collect(),
            new_rel,
        }),
        Err(err) => match file_ops::rename_path(root, &new_rel, &old_rel, ConflictPolicy::Cancel) {
            Ok(_) => Err(rewrite_failed_after_rename_undone(err)),
            Err(undo) => Err(AppError::IoFailure(format!(
                "改写失败且撤销改名也失败（{err}）；文件可能停在 {to_rel}：{undo}"
            ))),
        },
    }
}
