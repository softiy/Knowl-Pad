//! 链接改写域命令（PRD §5.3.3；4 个里本批 3 个，\`tag_rename_apply\` 属标签域 → M5）。
//! **两阶段设计**（技术方案 §6.1.1，PRD §5.3.3 明文）：

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::link_rewrite_store::{
    next_id, now_ms, put_operation, put_preview, take_preview,
};
use crate::commands::link_rewrite_store::{StoredOperation, StoredPreview};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use kp_domain::error::AppError;
use kp_domain::link_rewrite_apply::{
    apply, normalize_rel, plan_rename, rename_and_apply, validate_rename,
};

#[path = "link_rewrite_plan.rs"]
mod plan;
#[path = "link_rewrite_support.rs"]
mod support;
pub(crate) use support::{
    backup_root, ensure_fresh, log_rollback_failure, plan_to_edits, RewriteEdit, RewritePreview,
    RewriteResult,
};

/// 改名规格（PRD §5.3.3 的 \`rename: { from, to }\`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameSpec {
    pub from: String,
    pub to: String,
}

fn pool_of(state: &AppState) -> Result<std::sync::Arc<crate::storage::pool::DbPool>, KpError> {
    state.index_db().ok_or(KpError(AppError::VaultNotOpen))
}

fn candidates(pool: &crate::storage::pool::DbPool, from_ref: &str) -> Result<Vec<String>, KpError> {
    let stem = kp_domain::link_rewrite::stem_of(from_ref);
    crate::storage::link_query::files_referencing(pool, &stem).map_err(KpError)
}

pub(crate) fn link_rewrite_preview_impl(
    state: &AppState,
    from_ref: String,
    to_ref: String,
    rename: Option<RenameSpec>,
) -> Result<RewritePreview, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let pool = pool_of(state)?;
    // 冻结前统一路径写法（反斜杠/尾斜杠）；预览、冻结规格与执行阶段用同一份。
    let rename = rename.map(|r| RenameSpec {
        from: normalize_rel(&r.from),
        to: normalize_rel(&r.to),
    });
    let plan = match &rename {
        // 改名/移动：索引感知计划（只改 resolved 且指向受影响文件的入链），并先做安全校验。
        Some(spec) => plan::plan_for_rename(&pool, &root, &spec.from, &spec.to).map_err(KpError)?,
        // 通用批量改写：保留 from_ref → to_ref 的既有词干/目录语义（rename=None 的旧行为）。
        None => {
            let cands = candidates(&pool, &from_ref)?;
            plan_rename(&root, &from_ref, &to_ref, &cands).map_err(KpError)?
        }
    };

    let preview = RewritePreview {
        preview_id: next_id("p"),
        from_ref: from_ref.clone(),
        to_ref: to_ref.clone(),
        rename: rename.clone(),
        file_count: plan.changes.len(),
        span_count: plan.total_hits(),
        edits: plan_to_edits(&plan),
        skipped: plan.skipped.clone(),
        created_at_ms: now_ms(),
    };
    put_preview(
        state,
        preview.preview_id.clone(),
        StoredPreview {
            created_at_ms: preview.created_at_ms,
            // 冻结每个待改文件的 mtime（陈旧检测的一半；另一半是内容比对，见 apply）
            mtimes: plan
                .changes
                .iter()
                .map(|c| {
                    (
                        c.rel_path.clone(),
                        kp_domain::note_io::mtime_ms(&root.join(&c.rel_path)).unwrap_or(0),
                    )
                })
                .collect(),
            vault_root: root,
            from_ref,
            to_ref,
            rename: rename.map(|r| (r.from, r.to)),
            plan,
        },
    );
    Ok(preview)
}

pub(crate) fn link_rewrite_apply_impl(
    state: &AppState,
    preview_id: String,
    rename: Option<RenameSpec>,
) -> Result<RewriteResult, KpError> {
    // 一次性取出：取不到（未知/已消费/过期）统一是 E_PREVIEW_EXPIRED（PRD §5.2）。
    let stored = take_preview(state, &preview_id).ok_or(KpError(AppError::PreviewExpired))?;
    if stored.vault_root
        != state
            .current_root()
            .ok_or(KpError(AppError::VaultNotOpen))?
    {
        return Err(KpError(AppError::PreviewExpired));
    }
    // ── 执行阶段不得覆盖冻结规格（P0-01 / 审计 L7）────────────────────────────
    // 请求里的 rename 只用于一致性校验；真正执行的是预览冻结的 stored.rename。
    let requested = rename.map(|r| (normalize_rel(&r.from), normalize_rel(&r.to)));
    if let Some(req) = &requested {
        if stored.rename.as_ref() != Some(req) {
            return Err(KpError(AppError::RewriteFailed(
                "执行阶段的改名规格与预览冻结的不一致，已中止且未改动任何文件".to_string(),
            )));
        }
    }
    let rename_spec = stored.rename.clone();
    // 应用前再次校验：源仍存在、目标仍不存在、路径仍在 Vault 内且非受保护目录。
    if let Some((from, to)) = &rename_spec {
        validate_rename(&stored.vault_root, from, to).map_err(KpError)?;
    }

    // ── 陈旧检测（技术方案 §6.1.5）────────────────────────────────────────────
    ensure_fresh(&stored.vault_root, &stored.plan, &stored.mtimes).map_err(KpError)?;

    let operation_id = next_id("op");
    let (report, modified, renamed) = match &rename_spec {
        Some((from, to)) => {
            // 重命名与改写同属一次可回滚操作（FR-FILE-22）：先安全改名，再改映射后的当前位置。
            let applied = rename_and_apply(
                &stored.vault_root,
                &stored.plan,
                from,
                to,
                &backup_root(&stored.vault_root),
            )
            .map_err(|e| {
                log_rollback_failure(&e);
                KpError(e)
            })?;
            // StoredOperation.modified 记的是**改名后的当前位置**：回滚先恢复这些文件，再把名字/目录移回。
            (
                applied.report,
                applied.modified,
                Some((from.clone(), to.clone())),
            )
        }
        None => {
            let report = apply(
                &stored.vault_root,
                &stored.plan,
                &backup_root(&stored.vault_root),
            )
            .map_err(|e| {
                log_rollback_failure(&e);
                KpError(e)
            })?;
            let modified = stored
                .plan
                .changes
                .iter()
                .map(|c| c.rel_path.clone())
                .collect();
            (report, modified, None)
        }
    };

    // from_ref/to_ref 用于可追溯的日志（PRD ERR-04：写操作必须留痕）
    tracing::info!(
        operation_id = %operation_id,
        from_ref = %stored.from_ref,
        to_ref = %stored.to_ref,
        files = report.files,
        spans = report.hits,
        renamed = rename_spec.is_some(),
        "改写已落地（备份保留，可用 link_rewrite_rollback 回滚）"
    );

    put_operation(
        state,
        operation_id.clone(),
        StoredOperation {
            backup_dir: report.backup_dir.clone(),
            vault_root: stored.vault_root.clone(),
            modified,
            renamed,
        },
    );

    Ok(RewriteResult {
        operation_id,
        file_count: report.files,
        span_count: report.hits,
    })
}

#[tauri::command]
pub async fn link_rewrite_preview(
    from_ref: String,
    to_ref: String,
    rename: Option<RenameSpec>,
    state: State<'_, AppState>,
) -> Result<RewritePreview, KpError> {
    link_rewrite_preview_impl(&state, from_ref, to_ref, rename)
}

#[tauri::command]
pub async fn link_rewrite_apply(
    preview_id: String,
    rename: Option<RenameSpec>,
    state: State<'_, AppState>,
) -> Result<RewriteResult, KpError> {
    link_rewrite_apply_impl(&state, preview_id, rename)
}
