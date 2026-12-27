//! FR-LINK-23：链接格式批量转换的**只读预览**。确认/备份/回滚完全复用 M4 的 link_rewrite_apply / rollback。
use std::collections::BTreeMap;
use tauri::State;

use crate::commands::link_rewrite::{plan_to_edits, RewriteEdit};
use crate::commands::link_rewrite_store::{next_id, now_ms, put_preview, StoredPreview};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use crate::storage::link_format_query;
use kp_domain::error::AppError;
use kp_domain::link_format::{convert_links, short_ref_counts, LinkFormatInfo, LinkFormatTarget};
use kp_domain::link_rewrite_apply::{FileChange, RewritePlan};

const FORMAT_FROM_REF: &str = "__link-format__";

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkFormatPreview {
    pub preview_id: String,
    pub target_format: String,
    pub file_count: usize,
    pub span_count: usize,
    pub edits: Vec<RewriteEdit>,
    /// 未纳入转换的链接/文件及原因（锚点、歧义、悬空、同名候选、读取失败等）。
    pub skipped: Vec<String>,
    pub created_at_ms: u128,
}

/// 预览链接格式转换：不改文件、不消费 previewId；确认用既有 link_rewrite_apply。
pub(crate) fn link_format_preview_impl(
    state: &AppState,
    target_format: String,
) -> Result<LinkFormatPreview, KpError> {
    let target = LinkFormatTarget::parse(&target_format)
        .ok_or_else(|| KpError(AppError::RewriteFailed("未知的链接目标格式".to_string())))?;
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let pool = state.index_db().ok_or(KpError(AppError::VaultNotOpen))?;
    let rows = link_format_query::link_format_rows(&pool).map_err(KpError)?;
    let paths = link_format_query::active_file_rel_paths(&pool).map_err(KpError)?;
    let counts = short_ref_counts(&paths);
    let mut grouped: BTreeMap<String, Vec<LinkFormatInfo>> = BTreeMap::new();
    for r in rows {
        grouped
            .entry(r.src_rel_path)
            .or_default()
            .push(LinkFormatInfo {
                target_ref: r.target_ref,
                status: r.status,
                dst_rel_path: r.dst_rel_path,
                line: r.line,
            });
    }

    let mut plan = RewritePlan::default();
    let mut skipped = Vec::new();
    for (rel_path, infos) in grouped {
        let abs = root.join(&rel_path);
        let Ok(bytes) = std::fs::read(&abs) else {
            skipped.push(format!("{rel_path}（读取失败，未纳入转换）"));
            continue;
        };
        let Ok(old_content) = String::from_utf8(bytes) else {
            skipped.push(format!("{rel_path}（不是 UTF-8 文本，未猜测编码）"));
            continue;
        };
        let (new_content, hits, mut notes) =
            convert_links(&old_content, &infos, target, &counts).map_err(KpError)?;
        skipped.append(&mut notes);
        if hits > 0 && new_content != old_content {
            plan.changes.push(FileChange {
                rel_path,
                old_content,
                new_content,
                hits,
            });
        }
    }

    let created_at_ms = now_ms();
    let preview_id = next_id("lf");
    let preview = LinkFormatPreview {
        preview_id: preview_id.clone(),
        target_format: target.as_str().to_string(),
        file_count: plan.changes.len(),
        span_count: plan.total_hits(),
        edits: plan_to_edits(&plan),
        skipped,
        created_at_ms,
    };
    let mtimes = plan
        .changes
        .iter()
        .map(|c| {
            (
                c.rel_path.clone(),
                kp_domain::note_io::mtime_ms(&root.join(&c.rel_path)).unwrap_or(0),
            )
        })
        .collect();
    put_preview(
        state,
        preview_id,
        StoredPreview {
            created_at_ms,
            vault_root: root,
            from_ref: FORMAT_FROM_REF.to_string(),
            to_ref: target.as_str().to_string(),
            rename: None,
            plan,
            mtimes,
        },
    );
    Ok(preview)
}

#[tauri::command]
pub async fn link_format_preview(
    target_format: String,
    state: State<'_, AppState>,
) -> Result<LinkFormatPreview, KpError> {
    link_format_preview_impl(&state, target_format)
}
