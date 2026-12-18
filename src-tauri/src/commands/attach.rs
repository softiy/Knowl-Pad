//! 附件域命令（M6 批次 4；PRD §5.3.2 / §5.3.2.1，勘误 D-58）。
//! 薄命令体：真实文件逻辑在 `attach_fs`，只读查询在 `storage::attach_query`。

use tauri::State;

use crate::commands::attach_fs::{self, ConflictOn};
use crate::commands::attach_view::{
    AttachmentImportArgs, AttachmentPasteImageArgs, AttachmentUnreferencedItem, ImportResult,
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

#[tauri::command]
pub async fn attachment_import(
    state: State<'_, AppState>,
    args: AttachmentImportArgs,
) -> Result<ImportResult, KpError> {
    attachment_import_impl(&state, args)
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
