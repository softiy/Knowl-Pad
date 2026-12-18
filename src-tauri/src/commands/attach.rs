//! 附件域命令（M6 批次 4；PRD §5.3.2 / §5.3.2.1，勘误 D-58）。
//! 薄命令体：真实文件逻辑在 `attach_fs`，只读查询在 `storage::attach_query`。

use tauri::State;

use crate::commands::attach_fs::{self, ConflictOn};
use crate::commands::attach_view::{
    AttachmentImportArgs, AttachmentOpenArgs, AttachmentPasteImageArgs, AttachmentSearchArgs,
    AttachmentUnreferencedItem, ImportResult,
};
use crate::commands::paths::root_of;
use crate::error_wrapper::KpError;
use crate::state::AppState;
use kp_domain::error::AppError;

pub(crate) fn attachment_import_impl(
    state: &AppState,
    args: AttachmentImportArgs,
) -> Result<ImportResult, KpError> {
    let root = root_of(state)?;
    let result = attach_fs::import_source(
        &root,
        &args.source,
        args.target_dir.as_deref(),
        args.on_conflict.as_deref(),
    )
    .map_err(KpError)?;
    tracing::info!(action = "attachment_import", rel_path = %result.rel_path, size_bytes = result.size_bytes, "附件导入完成");
    Ok(result)
}

pub(crate) fn attachment_paste_image_impl(
    state: &AppState,
    args: AttachmentPasteImageArgs,
) -> Result<ImportResult, KpError> {
    let root = root_of(state)?;
    let (ext, bytes) =
        attach_fs::decode_paste_image(&args.ext, &args.bytes_b64).map_err(KpError)?;
    let name = attach_fs::pasted_image_name(&ext);
    let result = attach_fs::write_new_attachment(
        &root,
        args.target_dir.as_deref(),
        &name,
        &bytes,
        ConflictOn::RenameNew,
    )
    .map_err(KpError)?;
    tracing::info!(action = "attachment_paste_image", rel_path = %result.rel_path, size_bytes = result.size_bytes, "剪贴板图片已落盘");
    Ok(result)
}

pub(crate) fn attachment_unreferenced_list_impl(
    state: &AppState,
) -> Result<Vec<AttachmentUnreferencedItem>, KpError> {
    let pool = state
        .index_db()
        .ok_or_else(|| KpError(AppError::VaultNotOpen))?;
    let rows = crate::storage::attach_query::unreferenced_attachments(&pool).map_err(KpError)?;
    Ok(rows
        .into_iter()
        .map(|r| AttachmentUnreferencedItem {
            rel_path: r.rel_path,
            name: r.name,
            ext: r.ext,
            kind: r.kind,
            size_bytes: r.size_bytes,
            mtime_ms: r.mtime_ms,
        })
        .collect())
}

/// FR-ATTACH-12：全局搜索的附件文件名入口（只搜 name 列，不读正文、不进 note_fts）。
pub(crate) fn attachment_search_by_name_impl(
    state: &AppState,
    query: &str,
) -> Result<Vec<AttachmentUnreferencedItem>, KpError> {
    let pool = state
        .index_db()
        .ok_or_else(|| KpError(AppError::VaultNotOpen))?;
    let rows =
        crate::storage::attach_query::search_attachments_by_name(&pool, query).map_err(KpError)?;
    Ok(rows
        .into_iter()
        .map(|r| AttachmentUnreferencedItem {
            rel_path: r.rel_path,
            name: r.name,
            ext: r.ext,
            kind: r.kind,
            size_bytes: r.size_bytes,
            mtime_ms: r.mtime_ms,
        })
        .collect())
}

#[tauri::command]
pub async fn attachment_search_by_name(
    state: State<'_, AppState>,
    args: AttachmentSearchArgs,
) -> Result<Vec<AttachmentUnreferencedItem>, KpError> {
    attachment_search_by_name_impl(&state, &args.query)
}

#[tauri::command]
pub async fn attachment_import(
    state: State<'_, AppState>,
    args: AttachmentImportArgs,
) -> Result<ImportResult, KpError> {
    attachment_import_impl(&state, args)
}

/// FR-ATTACH-07：PDF 等附件交系统默认程序打开。只允许 Vault 内存在的文件，并只传路径给系统 API
/// （应用进程自身不发网络请求；SEC-08 / SEC-05 的最小权限路径）。
pub(crate) fn attachment_open_impl(state: &AppState, rel_path: &str) -> Result<(), KpError> {
    let root = root_of(state)?;
    let guard = kp_domain::path_guard::PathGuard::new(&root).map_err(KpError)?;
    let abs = guard.resolve(rel_path).map_err(KpError)?;
    if !abs.is_file() {
        return Err(KpError(AppError::FileNotFound(rel_path.to_string())));
    }
    tauri_plugin_opener::open_path(&abs, None::<&str>).map_err(|err| {
        tracing::warn!(error = %err, "用系统默认程序打开附件失败");
        KpError(AppError::IoFailure(
            "无法用系统默认程序打开该附件".to_string(),
        ))
    })?;
    tracing::info!(action = "attachment_open", rel_path = %rel_path, "已交系统默认程序打开附件");
    Ok(())
}

#[tauri::command]
pub async fn attachment_open(
    state: State<'_, AppState>,
    args: AttachmentOpenArgs,
) -> Result<(), KpError> {
    attachment_open_impl(&state, &args.rel_path)
}

#[tauri::command]
pub async fn attachment_paste_image(
    state: State<'_, AppState>,
    args: AttachmentPasteImageArgs,
) -> Result<ImportResult, KpError> {
    attachment_paste_image_impl(&state, args)
}

#[tauri::command]
pub async fn attachment_unreferenced_list(
    state: State<'_, AppState>,
) -> Result<Vec<AttachmentUnreferencedItem>, KpError> {
    attachment_unreferenced_list_impl(&state)
}
