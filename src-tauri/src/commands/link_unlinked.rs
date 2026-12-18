//! FR-LINK-16 未链接提及：只读扫描 + 转链接的预览（复用 link_rewrite_apply 的一次性 preview / 备份 / 回滚骨架）。

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::link_rewrite::{plan_to_edits, RewritePreview};
use crate::commands::link_rewrite_store::{next_id, now_ms, put_preview, StoredPreview};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use crate::storage::unlinked_query;
use kp_domain::error::AppError;
use kp_domain::link_rewrite_apply::{FileChange, RewritePlan};
use kp_domain::md_parse;
use kp_domain::path_guard::PathGuard;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedMentionView {
    pub rel_path: String,
    pub line: u32,
    pub col: u32,
    pub matched_text: String,
    pub context: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedMentionsArgs {
    pub rel_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedConvertArgs {
    pub source_rel_path: String,
    pub line: u32,
    pub col: u32,
    pub target_rel_path: String,
}

fn stem_of(rel_path: &str) -> String {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    if name.to_lowercase().ends_with(".md") {
        name[..name.len() - 3].to_string()
    } else {
        name.to_string()
    }
}

fn names_for_note(root: &std::path::Path, rel_path: &str) -> Result<Vec<String>, KpError> {
    let guard = PathGuard::new(root).map_err(KpError)?;
    let abs = guard.resolve(rel_path).map_err(KpError)?;
    let text = std::fs::read_to_string(&abs).map_err(|e| KpError(AppError::io_at(rel_path, &e)))?;
    let mut names = vec![stem_of(rel_path)];
    if let Some(fm) = md_parse::frontmatter::scan(&text).data {
        names.extend(fm.aliases);
    }
    Ok(names)
}

pub(crate) fn unlinked_mentions_impl(
    state: &AppState,
    rel_path: &str,
) -> Result<Vec<UnlinkedMentionView>, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let pool = state.index_db().ok_or(KpError(AppError::VaultNotOpen))?;
    let guard = PathGuard::new(&root).map_err(KpError)?;
    let target = guard.resolve(rel_path).map_err(KpError)?;
    if !target.is_file() {
        return Err(KpError(AppError::FileNotFound(rel_path.to_string())));
    }
    let names = names_for_note(&root, rel_path)?;
    let mut out = Vec::new();
    for src in unlinked_query::all_note_paths(&pool).map_err(KpError)? {
        if src == rel_path {
            continue;
        }
        let abs = guard.resolve(&src).map_err(KpError)?;
        let Ok(content) = std::fs::read_to_string(&abs) else {
            continue;
        };
        for m in kp_domain::link_unlinked::find_mentions(&content, &names) {
            out.push(UnlinkedMentionView {
                rel_path: src.clone(),
                line: m.line,
                col: m.col,
                matched_text: m.matched_text,
                context: m.context,
            });
        }
    }
    Ok(out)
}

pub(crate) fn unlinked_convert_preview_impl(
    state: &AppState,
    args: &UnlinkedConvertArgs,
) -> Result<RewritePreview, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let guard = PathGuard::new(&root).map_err(KpError)?;
    let src_abs = guard.resolve(&args.source_rel_path).map_err(KpError)?;
    let dst_abs = guard.resolve(&args.target_rel_path).map_err(KpError)?;
    if !dst_abs.is_file() {
        return Err(KpError(AppError::FileNotFound(
            args.target_rel_path.clone(),
        )));
    }
    let old_content = std::fs::read_to_string(&src_abs)
        .map_err(|e| KpError(AppError::io_at(&args.source_rel_path, &e)))?;
    let names = names_for_note(&root, &args.target_rel_path)?;
    let Some(hit) = kp_domain::link_unlinked::find_mentions(&old_content, &names)
        .into_iter()
        .find(|m| m.line == args.line && m.col == args.col)
    else {
        return Err(KpError(AppError::RewriteFailed(
            "该处已不再匹配未链接提及，请刷新".into(),
        )));
    };
    let target_ref = stem_of(&args.target_rel_path);
    let new_content = format!(
        "{}[[{}|{}]]{}",
        &old_content[..hit.start_byte],
        target_ref,
        hit.matched_text,
        &old_content[hit.end_byte..]
    );
    let mut plan = RewritePlan::default();
    plan.changes.push(FileChange {
        rel_path: args.source_rel_path.clone(),
        old_content,
        new_content,
        hits: 1,
    });
    let mtimes = vec![(
        args.source_rel_path.clone(),
        kp_domain::note_io::mtime_ms(&src_abs).unwrap_or(0),
    )];
    let preview = RewritePreview {
        preview_id: next_id("unlinkpreview"),
        from_ref: hit.matched_text.clone(),
        to_ref: format!("[[{target_ref}|{}]]", hit.matched_text),
        rename: None,
        file_count: 1,
        span_count: 1,
        edits: plan_to_edits(&plan),
        created_at_ms: now_ms(),
        skipped: vec![],
    };
    let pid = preview.preview_id.clone();
    put_preview(
        state,
        pid,
        StoredPreview {
            created_at_ms: preview.created_at_ms,
            vault_root: root,
            from_ref: hit.matched_text,
            to_ref: preview.to_ref.clone(),
            rename: None,
            plan,
            mtimes,
        },
    );
    Ok(preview)
}

#[tauri::command]
pub async fn link_unlinked_mentions(
    state: State<'_, AppState>,
    args: UnlinkedMentionsArgs,
) -> Result<Vec<UnlinkedMentionView>, KpError> {
    unlinked_mentions_impl(&state, &args.rel_path)
}

#[tauri::command]
pub async fn link_unlinked_convert_preview(
    state: State<'_, AppState>,
    args: UnlinkedConvertArgs,
) -> Result<RewritePreview, KpError> {
    unlinked_convert_preview_impl(&state, &args)
}
