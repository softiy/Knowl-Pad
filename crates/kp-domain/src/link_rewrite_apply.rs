//! 改写落地：**备份 → 原子写 → 任一步失败则整批回滚**（FR-FILE-21/22）。
//!
//! "不得出现中间状态"是本模块唯一的设计目标：
//! ① 每个文件用 note_io::atomic_write（临时文件 + 原子替换）→ 任何时刻磁盘上只可能是**完整旧内容**或**完整新内容**；
//! ② 批量场景先**全部备份**再写；任一文件写失败 → 用备份把**已写的全部还原** → 结果与开始前一致；
//! ③ 备份目录保留原名与内容，供用户"一键回滚"（AC-FILE-02）。

use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::link_rewrite::rewrite_references;
use crate::note_io;
use crate::path_guard::PathGuard;

#[path = "link_rewrite_rename.rs"]
mod rename;
pub use rename::{
    map_path_after_rename, normalize_rel, rename_and_apply, validate_rename, RenamedApply,
};

/// 单个文件的改写内容。
#[derive(Debug, Clone)]
pub struct FileChange {
    pub rel_path: String,
    /// 改写前的原文（回滚用，同时也用于"确实变了"的断言）
    pub old_content: String,
    pub new_content: String,
    /// 这个文件里实际改了几处链接（0 表示不改、不进计划）
    pub hits: usize,
}

/// 一次改写的完整计划（预览与落地共用）。
#[derive(Debug, Clone, Default)]
pub struct RewritePlan {
    pub changes: Vec<FileChange>,
    /// 因**不可读**（不存在/权限/非 UTF-8）而没能纳入计划的文件（含原因）。
    ///
    /// 审计 R3：此前是静默 continue，预览只说"将修改 N 个文件"，用户不知道还有文件没被处理 ——
    /// 而改名之后，这些文件里指向旧名的链接会**保持原样**（变成悬空）。必须回报。
    pub skipped: Vec<String>,
}

impl RewritePlan {
    pub fn total_hits(&self) -> usize {
        self.changes.iter().map(|c| c.hits).sum()
    }
    pub fn is_empty(&self) -> bool {
        self.changes.is_empty()
    }
}

/// 落地结果。
#[derive(Debug, Clone)]
pub struct ApplyReport {
    pub files: usize,
    pub hits: usize,
    pub backup_dir: PathBuf,
}

/// 生成计划：只读。**hits 为 0 的文件不进计划**（避免"打开了但没改"也产生备份噪音）。
pub fn plan_rename(
    root: &Path,
    from: &str,
    to: &str,
    rel_paths: &[String],
) -> Result<RewritePlan, AppError> {
    let mut changes = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for rel in rel_paths {
        let target = root.join(rel);
        let Ok(bytes) = std::fs::read(&target) else {
            // 索引与磁盘短暂不一致时跳过，但**必须记下来**（审计 R3）：
            // 这些文件里的旧名链接不会被改，改名后会悬空。
            skipped.push(format!("{rel}（读取失败：文件可能已被移走或没有权限）"));
            continue;
        };
        let Ok(old_content) = String::from_utf8(bytes) else {
            skipped.push(format!("{rel}（不是 UTF-8 文本，未猜测编码）"));
            continue;
        };
        let (new_content, hits) = rewrite_references(&old_content, from, to);
        if hits > 0 && new_content != old_content {
            changes.push(FileChange {
                rel_path: rel.clone(),
                old_content,
                new_content,
                hits,
            });
        }
    }
    Ok(RewritePlan { changes, skipped })
}

/// 落地计划：**全有或全无**。
///
/// 步骤：建备份目录 → 逐个备份 → 逐个原子写；任一步失败 → 还原所有已写文件并把
/// 备份留在原处（便于用户查看），返回错误。
///
/// 备份目录名用链接域的前缀（**链接改写的既有行为不变**）；标签改名走 @@apply_with_prefix@@，
/// 传 @@tag-rename@@ —— 免得用户在回滚列表里看到 @@link-rewrite-*@@ 却不知道那是标签改名留下的。
pub fn apply(root: &Path, plan: &RewritePlan, backup_root: &Path) -> Result<ApplyReport, AppError> {
    apply_with_prefix(root, plan, backup_root, "link-rewrite")
}

/// 同 @@apply@@，但备份目录名用调用方给的前缀（@@<prefix>-<stamp>@@）。
///
/// 参数化只加参数、**不改语义**（AC-TAG-02 的"全有或全无"与备份行为完全一致）。
pub fn apply_with_prefix(
    root: &Path,
    plan: &RewritePlan,
    backup_root: &Path,
    prefix: &str,
) -> Result<ApplyReport, AppError> {
    if plan.is_empty() {
        return Ok(ApplyReport {
            files: 0,
            hits: 0,
            backup_dir: backup_root.to_path_buf(),
        });
    }
    // 写入口统一走 resolve_write：拒绝 `.knowlpad`/`.obsidian`/`.git` 及其 8.3 短名/符号链接变体；
    // 所有目标先解析（失败时不创建备份目录、不写任何文件）。
    let guard = PathGuard::new(root)?;
    let targets: Vec<std::path::PathBuf> = plan
        .changes
        .iter()
        .map(|change| guard.resolve_write(&change.rel_path))
        .collect::<Result<_, _>>()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let backup_dir = backup_root.join(format!("{prefix}-{stamp}"));
    std::fs::create_dir_all(&backup_dir)
        .map_err(|e| AppError::IoFailure(format!("创建备份目录失败：{e}")))?;

    // ① 先全部备份（此时磁盘尚未改动，失败可直接返回）
    for (i, change) in plan.changes.iter().enumerate() {
        let backup = backup_dir.join(format!("{i}.bak"));
        std::fs::write(&backup, change.old_content.as_bytes())
            .map_err(|e| AppError::IoFailure(format!("写备份失败（{}）：{e}", change.rel_path)))?;
    }

    // ② 逐个原子写；任一失败 → 还原已写的
    let mut written: Vec<usize> = Vec::new();
    for (i, change) in plan.changes.iter().enumerate() {
        let target = &targets[i];
        match note_io::atomic_write(target, change.new_content.as_bytes()) {
            Ok(()) => written.push(i),
            Err(err) => {
                // 技术方案 §6.1.6：回滚失败是**唯一无法保证「用户数据完好」**的路径 ——
                // 必须点名文件并返回专用错误，**禁止**把"尝试数"说成"已回滚数"（审计 R1）。
                let mut failures: Vec<String> = Vec::new();
                for j in written.iter().rev() {
                    let done = &plan.changes[*j];
                    let target = &targets[*j];
                    if let Err(e) = note_io::atomic_write(target, done.old_content.as_bytes()) {
                        failures.push(format!("{}（{e}）", done.rel_path));
                    }
                }
                if !failures.is_empty() {
                    return Err(AppError::RollbackFailed {
                        failures,
                        backup_dir: backup_root.display().to_string(),
                    });
                }
                return Err(AppError::IoFailure(format!(
                    "改写 {} 失败，已回滚 {} 个文件：{err}",
                    change.rel_path,
                    written.len()
                )));
            }
        }
    }

    Ok(ApplyReport {
        files: plan.changes.len(),
        hits: plan.total_hits(),
        backup_dir,
    })
}

/// **重命名 + 链接改写作为一次原子操作**（FR-FILE-22）——通用批量改写的便捷入口。
///
/// 顺序固定为：生成计划（只读）→ **先安全改名** → 再对映射后的当前位置落地改写；
/// 失败由 `apply` 还原已写文件并撤销改名。安全校验与路径映射见 `link_rewrite_rename`。
///
/// 注意：命令层的改名/移动流程（P0-01/03）走索引感知计划并直接调用 `rename_and_apply`；
/// 本函数保留给「按 from/to 的通用批量改写 + 同时改名」与既有测试。
///
/// 返回（落地报告, 改名后的相对路径）。
pub fn rename_with_rewrite(
    root: &Path,
    from_rel: &str,
    to_rel: &str,
    rel_paths: &[String],
    backup_root: &Path,
) -> Result<(ApplyReport, String), AppError> {
    // 计划：大小写不敏感的匹配由改写器内部按词干处理；新引用的**大小写属于用户的新名**。
    let plan = plan_rename(root, from_rel, to_rel, rel_paths)?;
    let outcome = rename_and_apply(root, &plan, from_rel, to_rel, backup_root)?;
    Ok((outcome.report, outcome.new_rel))
}
