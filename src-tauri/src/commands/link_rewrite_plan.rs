//! 索引感知的「改名/移动 + 链接改写」计划（P0-03）。
//!
//! 计划**只按索引 `link` 表**里 `status = 'resolved'` 且 `dst_file_id` 指向受影响文件（单文件或
//! 目录下全部文件）的入链构造：每条入链的 `target_ref` 取自索引原文，与受影响文件的新位置一起
//! 算成新 `target_ref`；同一源文件内汇总成 old→new 映射，再交给纯函数 `rewrite_by_mapping`。
//! 因此不会误改指向同名他文的链接（dst_file_id 不同），也不碰别名链接与非 resolved 链接。
//!
//! 只读：改名本身由 `rename_and_apply` 在执行阶段按路径白名单校验后完成。

use std::collections::BTreeMap;
use std::path::Path;

use kp_domain::error::AppError;
use kp_domain::link_rewrite::{is_alias_target_ref, renamed_target_ref, rewrite_by_mapping};
use kp_domain::link_rewrite_apply::{
    map_path_after_rename, validate_rename, FileChange, RewritePlan,
};

use crate::storage::pool::DbPool;

/// 受影响文件：单文件直接返回；目录则递归收集其中全部文件（跳过索引忽略目录）。
fn affected_files(root: &Path, from: &str, is_dir: bool) -> Result<Vec<String>, AppError> {
    if !is_dir {
        return Ok(vec![from.to_string()]);
    }
    let mut out = Vec::new();
    let mut stack = vec![(root.join(from), from.to_string())];
    while let Some((dir, rel)) = stack.pop() {
        for entry in std::fs::read_dir(&dir).map_err(AppError::from)? {
            let entry = entry.map_err(AppError::from)?;
            let name = entry.file_name().to_string_lossy().to_string();
            let child_rel = format!("{rel}/{name}");
            let ty = entry.file_type().map_err(AppError::from)?;
            if ty.is_dir() {
                if !crate::index_engine::is_ignored_dir(&name) {
                    stack.push((entry.path(), child_rel));
                }
            } else if ty.is_file() {
                out.push(child_rel);
            }
        }
    }
    out.sort();
    Ok(out)
}

/// 构建改名/移动的索引感知改写计划（只读；校验失败直接返回，磁盘零改动）。
pub(crate) fn plan_for_rename(
    pool: &DbPool,
    root: &Path,
    from: &str,
    to: &str,
) -> Result<RewritePlan, AppError> {
    validate_rename(root, from, to)?;
    let is_dir = root.join(from).is_dir();
    let affected = affected_files(root, from, is_dir)?;
    let mut by_source: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for dst in &affected {
        let new_rel = map_path_after_rename(dst, from, to);
        for row in crate::storage::link_query::backlinks_for(pool, dst)? {
            if is_alias_target_ref(&row.target_ref, dst) {
                continue;
            }
            let new_ref = renamed_target_ref(&row.target_ref, &new_rel, is_dir);
            if new_ref == row.target_ref.trim() {
                continue;
            }
            by_source
                .entry(row.src_rel_path)
                .or_default()
                .insert(row.target_ref.trim().to_string(), new_ref);
        }
    }
    let mut plan = RewritePlan::default();
    for (src_rel, mapping) in by_source {
        let pairs: Vec<(String, String)> = mapping.into_iter().collect();
        let abs = root.join(&src_rel);
        let Ok(bytes) = std::fs::read(&abs) else {
            plan.skipped
                .push(format!("{src_rel}（读取失败：文件可能已被移走或没有权限）"));
            continue;
        };
        let Ok(old_content) = String::from_utf8(bytes) else {
            plan.skipped
                .push(format!("{src_rel}（不是 UTF-8 文本，未猜测编码）"));
            continue;
        };
        let (new_content, hits) = rewrite_by_mapping(&old_content, &pairs);
        if hits > 0 && new_content != old_content {
            plan.changes.push(FileChange {
                rel_path: src_rel,
                old_content,
                new_content,
                hits,
            });
        }
    }
    Ok(plan)
}
