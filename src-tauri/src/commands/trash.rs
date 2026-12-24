//! 回收站域命令（PRD §5.3.8，M7）：薄壳只做参数搬运/后台执行/日志映射。
use crate::commands::paths::root_of;
use crate::commands::trash_view::{TrashIdArgs, TrashListArgs, TrashRestoreArgs};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use crate::storage::global;
use kp_domain::error::AppError;
use kp_domain::trash_list::{self, TrashPage};
use kp_domain::trash_remove::{self, CleanupResult, EmptyResult};
use kp_domain::trash_restore::{self, RestorePolicy, RestoreResult};
use std::time::{SystemTime, UNIX_EPOCH};

const DEFAULT_EXPIRE_DAYS: u32 = 30;
const MAX_EXPIRE_DAYS: u32 = 3650;

pub(crate) fn join_error(err: tauri::Error) -> KpError {
    tracing::error!(error = %err, "后台任务失败");
    KpError(AppError::IoFailure(
        "操作未能完成，后台任务异常。请重试；若持续出现，请重启应用。".to_string(),
    ))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 读全局回收站偏好：缺省（开启、30 天）；非法值回落默认，关闭开关优先。
fn cleanup_settings(state: &AppState) -> (bool, u32) {
    let Some(pool) = state.global_db() else {
        return (true, DEFAULT_EXPIRE_DAYS);
    };
    let auto = global::read_preference(&pool, "trash.autoExpire")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<bool>(&raw).ok())
        .unwrap_or(true);
    let days = global::read_preference(&pool, "trash.expireDays")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<u32>(&raw).ok())
        .filter(|d| (1..=MAX_EXPIRE_DAYS).contains(d))
        .unwrap_or(DEFAULT_EXPIRE_DAYS);
    (auto, days)
}

/// 启动/打开 Vault 后执行一次过期清理；失败只写日志，不阻断打开。
pub(crate) fn cleanup_on_open(state: &AppState) {
    let (auto, days) = cleanup_settings(state);
    if !auto {
        return;
    }
    let Ok(root) = root_of(state) else {
        return;
    };
    match trash_remove::cleanup_expired(&root, now_ms(), days) {
        Ok(r) if r.deleted_count > 0 => {
            tracing::info!(deleted_count = r.deleted_count, "回收站启动过期清理完成");
        }
        Ok(_) => {}
        Err(err) => tracing::warn!(code = err.code(), "回收站启动过期清理失败"),
    }
}

#[tauri::command]
pub async fn trash_list(
    state: tauri::State<'_, AppState>,
    args: TrashListArgs,
) -> Result<TrashPage, KpError> {
    let root = root_of(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        trash_list::list_trash(&root, args.page).map_err(KpError)
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn trash_restore(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: TrashRestoreArgs,
) -> Result<RestoreResult, KpError> {
    let root = root_of(&state)?;
    let pool = state.index_db();
    let app_for_sync = app.clone();
    let id = args.trash_id;
    let policy = match args.on_conflict {
        Some(arg) => arg.into_policy().map_err(KpError)?,
        None => RestorePolicy::Fail,
    };
    let id_for_log = id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let result = trash_restore::restore_trash(&root, &id, &policy).map_err(KpError)?;
        if let Some(pool) = pool.as_ref() {
            super::trash_index::sync_restored(&app_for_sync, pool, &root, &result.rel_path);
        }
        Ok::<_, KpError>(result)
    })
    .await
    .map_err(join_error)??;
    tracing::info!(
        action = "trash_restore",
        trash_id = %id_for_log,
        rel_path = %result.rel_path,
        "已从回收站恢复"
    );
    Ok(result)
}

#[tauri::command]
pub async fn trash_delete_permanent(
    state: tauri::State<'_, AppState>,
    args: TrashIdArgs,
) -> Result<(), KpError> {
    let root = root_of(&state)?;
    let id = args.trash_id;
    let id_for_log = id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        trash_remove::delete_permanently(&root, &id).map_err(KpError)
    })
    .await
    .map_err(join_error)??;
    tracing::info!(action = "trash_delete_permanent", trash_id = %id_for_log, "已彻底删除回收站条目");
    Ok(())
}

#[tauri::command]
pub async fn trash_empty(state: tauri::State<'_, AppState>) -> Result<EmptyResult, KpError> {
    let root = root_of(&state)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        trash_remove::empty_trash(&root).map_err(KpError)
    })
    .await
    .map_err(join_error)??;
    tracing::info!(
        action = "trash_empty",
        deleted_count = result.deleted_count,
        "已清空回收站"
    );
    Ok(result)
}

#[tauri::command]
pub async fn trash_cleanup_expired(
    state: tauri::State<'_, AppState>,
) -> Result<CleanupResult, KpError> {
    let (auto, days) = cleanup_settings(&state);
    if !auto {
        return Ok(CleanupResult {
            deleted_count: 0,
            kept_count: 0,
        });
    }
    let root = root_of(&state)?;
    let now = now_ms();
    let result = tauri::async_runtime::spawn_blocking(move || {
        trash_remove::cleanup_expired(&root, now, days).map_err(KpError)
    })
    .await
    .map_err(join_error)??;
    if result.deleted_count > 0 {
        tracing::info!(
            action = "trash_cleanup_expired",
            deleted_count = result.deleted_count,
            "回收站过期清理完成"
        );
    }
    Ok(result)
}

#[cfg(test)]
#[path = "trash_tests.rs"]
mod tests;
