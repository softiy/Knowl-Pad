//! 标签删除的命令面（FR-TAG-11）：`tag_delete_preview` + `tag_delete_apply`。
//! 复用链接改写的预览/备份/原子/全有或全无骨架；纯 planner 在 kp_domain::tag_delete。

use serde::Deserialize;
use tauri::State;

use crate::commands::link::pool_of;
use crate::commands::link_rewrite::{
    backup_root, ensure_fresh, log_rollback_failure, plan_to_edits, RewritePreview, RewriteResult,
};
use crate::commands::link_rewrite_store::{
    next_id, now_ms, put_operation, put_preview, take_preview, StoredOperation, StoredPreview,
};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use crate::storage::tag_query;
use kp_domain::error::AppError;
use kp_domain::link_rewrite_apply::{self, FileChange, RewritePlan};
use kp_domain::tag_delete;

const BACKUP_PREFIX: &str = "tag-delete";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDeletePreviewArgs {
    pub tag_norm: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDeleteApplyArgs {
    pub tag_norm: String,
    pub preview_id: String,
}

fn normalized_norm(tag_norm: &str) -> Result<String, KpError> {
    let tag = tag_norm.trim().to_lowercase();
    if tag.is_empty() || tag.contains('#') || tag.chars().any(char::is_whitespace) {
        return Err(KpError(AppError::InvalidFilename(
            "标签规范键为空或含非法字符".into(),
        )));
    }
    Ok(tag)
}

/// 预览（只读）：定位会删除的本标签/子孙标签文本并冻结给 apply。
pub(crate) fn tag_delete_preview_impl(
    state: &AppState,
    tag_norm: String,
) -> Result<RewritePreview, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let pool = pool_of(state)?;
    let tag = normalized_norm(&tag_norm)?;
    let candidates = tag_query::files_with_tag(&pool, &tag).map_err(KpError)?;
    if candidates.is_empty() {
        return Err(KpError(AppError::FileNotFound(format!(
            "标签不存在：{tag}"
        ))));
    }
    let mut plan = RewritePlan::default();
    let mut mtimes: Vec<(String, i64)> = Vec::new();
    for rel_path in candidates {
        let abs = root.join(&rel_path);
        let Ok(old_content) = std::fs::read_to_string(&abs) else {
            plan.skipped.push(rel_path);
            continue;
        };
        let outcome = tag_delete::delete_tags(&old_content, &tag);
        if outcome.hits == 0 {
            continue;
        }
        mtimes.push((
            rel_path.clone(),
            kp_domain::note_io::mtime_ms(&abs).unwrap_or(0),
        ));
        plan.changes.push(FileChange {
            rel_path,
            old_content,
            new_content: outcome.new_content,
            hits: outcome.hits,
        });
    }
    if plan.changes.is_empty() {
        return Err(KpError(AppError::FileNotFound(format!(
            "没有可删除的标签文本：{tag}"
        ))));
    }
    let preview = RewritePreview {
        preview_id: next_id("tagdelpreview"),
        from_ref: tag.clone(),
        to_ref: String::new(),
        rename: None,
        file_count: plan.changes.len(),
        span_count: plan.total_hits(),
        edits: plan_to_edits(&plan),
        created_at_ms: now_ms(),
        skipped: plan.skipped.clone(),
    };
    put_preview(
        state,
        preview.preview_id.clone(),
        StoredPreview {
            created_at_ms: preview.created_at_ms,
            vault_root: root,
            from_ref: tag,
            to_ref: String::new(),
            rename: None,
            plan,
            mtimes,
        },
    );
    Ok(preview)
}

/// 落地（⚠️ 写操作）：一次性消费 preview，全有或全无（与 tag 改名同一骨架）。
pub(crate) fn tag_delete_apply_impl(
    state: &AppState,
    tag_norm: String,
    preview_id: String,
) -> Result<RewriteResult, KpError> {
    let tag = normalized_norm(&tag_norm)?;
    let stored = take_preview(state, &preview_id).ok_or(KpError(AppError::PreviewExpired))?;
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    if stored.vault_root != root {
        return Err(KpError(AppError::PreviewExpired));
    }
    if stored.from_ref != tag || !stored.to_ref.is_empty() {
        return Err(KpError(AppError::RewriteFailed(
            "预览与执行参数不一致，已中止（请重新预览）".into(),
        )));
    }
    ensure_fresh(&stored.vault_root, &stored.plan, &stored.mtimes).map_err(KpError)?;
    let operation_id = next_id("op");
    let report = link_rewrite_apply::apply_with_prefix(
        &stored.vault_root,
        &stored.plan,
        &backup_root(&stored.vault_root),
        BACKUP_PREFIX,
    )
    .map_err(|e| {
        log_rollback_failure(&e);
        KpError(e)
    })?;
    put_operation(
        state,
        operation_id.clone(),
        StoredOperation {
            backup_dir: report.backup_dir.clone(),
            vault_root: stored.vault_root.clone(),
            modified: stored
                .plan
                .changes
                .iter()
                .map(|c| c.rel_path.clone())
                .collect(),
            renamed: None,
        },
    );
    Ok(RewriteResult {
        operation_id,
        file_count: report.files,
        span_count: report.hits,
    })
}

#[tauri::command]
pub async fn tag_delete_preview(
    state: State<'_, AppState>,
    args: TagDeletePreviewArgs,
) -> Result<RewritePreview, KpError> {
    tag_delete_preview_impl(&state, args.tag_norm)
}

#[tauri::command]
pub async fn tag_delete_apply(
    state: State<'_, AppState>,
    args: TagDeleteApplyArgs,
) -> Result<RewriteResult, KpError> {
    tag_delete_apply_impl(&state, args.tag_norm, args.preview_id)
}
