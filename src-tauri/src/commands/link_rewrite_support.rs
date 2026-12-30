//! 改写命令层的共用视图与校验（从 link_rewrite.rs 拆出，保持两文件低于 CODE-11 警告线）。
//!
//! 标签改名（tag_rewrite/tag_delete）、未链接提及与链接格式转换都复用这里的视图与陈旧检测，
//! 因此这些函数仍经 `commands::link_rewrite` 原路径 re-export，既有调用方无需改动。

use serde::Serialize;

use kp_domain::error::AppError;
use kp_domain::link_rewrite_apply::RewritePlan;

use super::RenameSpec;

/// 一处改写的前后片段（如 `[[A]]` → `[[B]]`）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceDiffView {
    pub line: u32,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteEdit {
    pub rel_path: String,
    pub hits: usize,
    /// 逐处差异（技术方案 §6.1.1：每一处的原文 → 新文）。为控 IPC 载荷，每个文件最多 20 处；
    /// 完整处数仍看 `hits`。
    pub occurrences: Vec<OccurrenceDiffView>,
}

/// PRD §5.3.3 的 `RewritePreview`：`preview_id` + 明细（文件数、处数、逐文件处数）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewritePreview {
    pub preview_id: String,
    pub from_ref: String,
    pub to_ref: String,
    /// 冻结的改名规格（有则执行阶段与之合并为同一次可回滚操作，FR-FILE-22）。
    pub rename: Option<RenameSpec>,
    pub file_count: usize,
    pub span_count: usize,
    pub edits: Vec<RewriteEdit>,
    pub created_at_ms: u128,
    /// 因不可读而跳过、**未被处理**的文件（审计 R3）。非空时 UI 必须提示：
    /// 它们里面指向旧名的链接会保持原样，改名后会悬空。
    pub skipped: Vec<String>,
}

/// PRD §5.3.3 的 `RewriteResult`。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteResult {
    pub operation_id: String,
    pub file_count: usize,
    pub span_count: usize,
}

pub(crate) fn backup_root(root: &std::path::Path) -> std::path::PathBuf {
    root.join(kp_domain::vault_paths::INTERNAL_DIR)
        .join(kp_domain::vault_paths::BACKUP_DIR)
}

/// 把改写计划映射成预览用的逐文件条目（含逐处差异）。
pub(crate) fn plan_to_edits(plan: &RewritePlan) -> Vec<RewriteEdit> {
    /// 每个文件最多展示多少处差异（IPC 载荷控制）。
    const MAX_PER_FILE: usize = 20;
    plan.changes
        .iter()
        .map(|c| RewriteEdit {
            rel_path: c.rel_path.clone(),
            hits: c.hits,
            occurrences: kp_domain::link_rewrite_diff::occurrence_diffs(
                &c.old_content,
                &c.new_content,
                MAX_PER_FILE,
            )
            .into_iter()
            .map(|d| OccurrenceDiffView {
                line: d.line,
                before: d.before,
                after: d.after,
            })
            .collect(),
        })
        .collect()
}

/// 陈旧检测（技术方案 §6.1.5，双重保护：mtime + 内容）。**链接改写与标签改名共用本实现。**
///
/// 预览冻结了每个待改文件的 (mtime, 原文)。预览到执行之间用户可能切到别的编辑器改了文件 ——
/// 那时按旧内容整文件覆盖就是**静默覆盖用户数据**（P-2 / R-07 禁止）。
/// 任一文件不一致 ⇒ 返回 `E_REWRITE_FAILED`，调用方必须**整体中止且磁盘零改动**。
pub(crate) fn ensure_fresh(
    root: &std::path::Path,
    plan: &RewritePlan,
    mtimes: &[(String, i64)],
) -> Result<(), AppError> {
    let mut stale: Vec<String> = Vec::new();
    for change in &plan.changes {
        let abs = root.join(&change.rel_path);
        let expect_mtime = mtimes
            .iter()
            .find(|(rel, _)| rel == &change.rel_path)
            .map(|(_, m)| *m);
        let changed = match expect_mtime {
            // ① mtime 变了 → 陈旧
            Some(m) if m != kp_domain::note_io::mtime_ms(&abs).unwrap_or(0) => true,
            // ② mtime 没变（或没记录）时比内容；读不到（被删/权限变）也算陈旧
            _ => std::fs::read_to_string(&abs)
                .map(|now| now != change.old_content)
                .unwrap_or(true),
        };
        if changed {
            stale.push(change.rel_path.clone());
        }
    }
    if stale.is_empty() {
        return Ok(());
    }
    Err(AppError::RewriteFailed(format!(
        "预览之后这些文件已被外部修改，已中止且未改动任何文件：{}",
        stale.join("、")
    )))
}

/// 技术方案 §6.1.6 的第 ③ 条：**回滚失败必须写 ERROR 级日志**。
///
/// 域层不依赖 tracing，所以日志在这里做。注意 **SEC-09**：日志的上下文里**不得出现用户数据**
/// （文件路径也不行）—— 这里只记变体名与失败数；具体是哪些文件，走**面向用户**的错误消息。
/// 这一点与技术方案 §6.1.6 的示意代码（`tracing::error!(?failures, …)`）不同，按 SEC-09 从严。
pub(crate) fn log_rollback_failure(e: &AppError) {
    if let AppError::RollbackFailed { failures, .. } = e {
        tracing::error!(
            kind = e.kind(),
            failed_files = failures.len(),
            "链接改写回滚失败：用户数据可能停在中间状态（备份已保留，需在 UI 显著提示）"
        );
    }
}
