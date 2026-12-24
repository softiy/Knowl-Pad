//! `trash_delete_batch` / `trash_delete_cancel`（M7 FR-TRASH-10 / D-68）与活动作业注册表。
use crate::commands::file_write::DeleteResult;
use crate::commands::paths::root_of;
use crate::commands::trash::join_error;
use crate::commands::trash_batch_registry::{active, lock, BatchOp};
use crate::commands::trash_view::{TrashBatchArgs, TrashCancelArgs};
use crate::error_wrapper::KpError;
use crate::state::AppState;
use kp_domain::error::AppError;
use kp_domain::trash_batch::{self, BatchPhase};
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashProgress {
    pub operation_id: String,
    pub phase: &'static str,
    pub done: u64,
    pub total: u64,
}

pub(crate) fn valid_operation_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn phase_name(phase: BatchPhase) -> &'static str {
    match phase {
        BatchPhase::Moving => "moving",
        BatchPhase::RollingBack => "rollingBack",
    }
}

#[tauri::command]
pub async fn trash_delete_batch(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    args: TrashBatchArgs,
) -> Result<DeleteResult, KpError> {
    let op_id = args.operation_id;
    if !valid_operation_id(&op_id) {
        return Err(KpError(AppError::IoFailure(
            "操作 ID 仅允许 1–128 位英文字母、数字、下划线或连字符".to_string(),
        )));
    }
    let root = root_of(&state)?;
    let op = Arc::new(BatchOp::default());
    {
        let mut map = lock(active());
        if map.contains_key(&op_id) {
            return Err(KpError(AppError::FileExists(
                "该批删除任务仍在进行，请稍后重试".to_string(),
            )));
        }
        map.insert(op_id.clone(), op.clone());
    }
    let task_id = op_id.clone();
    let op_for_task = op.clone();
    let pool = state.index_db();
    let app_for_sync = app.clone();
    let mut last_emit: Option<Instant> = None;
    let app_for_task = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let mut progress = |phase: BatchPhase, done: u64, total: u64| {
            let now = Instant::now();
            let due = last_emit
                .map(|t| now.duration_since(t) >= Duration::from_millis(100))
                .unwrap_or(true);
            if phase == BatchPhase::RollingBack || due || done == total {
                let _ = app_for_task.emit(
                    "kp://trash/progress",
                    TrashProgress {
                        operation_id: task_id.clone(),
                        phase: phase_name(phase),
                        done,
                        total,
                    },
                );
                last_emit = Some(now);
            }
        };
        let result = trash_batch::delete_batch(
            &root,
            &args.rel_path,
            args.recursive,
            &mut progress,
            &|| op_for_task.cancelled.load(Ordering::Acquire),
            &|| op_for_task.seal_for_commit(),
        );
        match &result {
            Ok(out) => {
                if let Some(pool) = pool.as_ref() {
                    super::trash_index::sync_deleted(&app_for_sync, pool, &root, &out.rel_path);
                }
            }
            Err(err) => {
                if err.code() != "E_CANCELLED" {
                    *lock(&op_for_task.failure) = Some(err.to_string());
                }
                // 取消/移动失败时已回滚到磁盘；watcher 可能已处理过中间 Removed，必须显式复原索引。
                if let Some(pool) = pool.as_ref() {
                    super::trash_index::sync_restored(&app_for_sync, pool, &root, &args.rel_path);
                }
            }
        }
        op_for_task.finished.store(true, Ordering::Release);
        result
            .map(|o| DeleteResult {
                rel_path: o.rel_path,
                trashed_count: o.trashed_count,
            })
            .map_err(KpError)
    })
    .await;
    lock(active()).remove(&op_id);
    let result = joined.map_err(join_error)?;
    match &result {
        Ok(out) => tracing::info!(
            action = "trash_delete_batch",
            trashed_count = out.trashed_count,
            "批删除完成"
        ),
        Err(err) if err.0.code() == "E_CANCELLED" => tracing::info!("批删除已取消并回滚"),
        Err(err) => tracing::warn!(code = err.0.code(), "批删除失败"),
    }
    result
}

#[tauri::command]
pub async fn trash_delete_cancel(args: TrashCancelArgs) -> Result<(), KpError> {
    let Some(op) = lock(active()).get(&args.operation_id).cloned() else {
        return Ok(());
    };
    let accepted = op.begin_cancel();
    let waited = tauri::async_runtime::spawn_blocking(move || {
        while !op.finished.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }
        if accepted {
            if let Some(msg) = lock(&op.failure).clone() {
                return Err(KpError(AppError::IoFailure(format!(
                    "取消批删除失败：{msg}"
                ))));
            }
        }
        Ok(())
    })
    .await
    .map_err(join_error)?;
    waited
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_id_validation_is_ascii_bounded_and_unique_key_safe() {
        assert!(valid_operation_id("op-1_a"));
        assert!(valid_operation_id(&"a".repeat(128)));
        assert!(!valid_operation_id(""));
        assert!(!valid_operation_id(&"a".repeat(129)));
        assert!(!valid_operation_id("a b"));
        assert!(!valid_operation_id("a/b"));
        assert!(!valid_operation_id("中文"));
    }

    #[test]
    fn cancel_and_commit_seal_are_mutually_exclusive() {
        let cancelled_first = BatchOp::default();
        assert!(cancelled_first.begin_cancel());
        assert!(!cancelled_first.seal_for_commit());
        let commit_first = BatchOp::default();
        assert!(commit_first.seal_for_commit());
        assert!(!commit_first.begin_cancel());
    }

    #[test]
    fn progress_serializes_ipc_camel_case_fields() {
        let p = TrashProgress {
            operation_id: "op1".into(),
            phase: "moving",
            done: 1,
            total: 2,
        };
        let v = serde_json::to_value(p).unwrap();
        assert_eq!(v["operationId"], serde_json::json!("op1"));
        assert_eq!(v["phase"], serde_json::json!("moving"));
    }
}
