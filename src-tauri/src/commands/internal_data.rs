//! FR-SIG-04 / P0-10：删除 `.knowlpad/` 前的本地数据预览与带警示的重建入口。
//!
//! `.knowlpad/` 同时保存**非派生数据**：回收站实体/清单与覆盖前备份。删除它会一并丢失它们；
//! 因此这里把「删除整个 .knowlpad 并重新打开」做成显式、可预览计数的操作，供 SettingsPanel 二次确认。

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, State};

use super::vault::reconcile_after_open;
use super::vault_lifecycle::{activate_vault, close_current, prepare_vault};
use super::vault_types::VaultInfo;
use crate::error_wrapper::KpError;
use crate::state::AppState;
use kp_domain::error::AppError;

/// 删除 `.knowlpad/` 前展示的待删除条目统计。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InternalDataPreview {
    /// 回收站清单中可解析的条目数（与 trash_list.total 同口径）。
    pub trash_items: usize,
    /// `.knowlpad/backup/` 下的备份文件数（递归统计普通文件）。
    pub backup_entries: usize,
    /// 合计待删除条目数。
    pub total_entries: usize,
}

fn internal_dir(root: &Path) -> PathBuf {
    root.join(kp_domain::vault_paths::INTERNAL_DIR)
}

/// 统计 `.knowlpad/backup/` 下普通文件数；不跟随符号链接，读目录失败按 0 计（预览不阻断，真正删除前仍二次确认）。
fn count_backup_entries(root: &Path) -> usize {
    fn walk(dir: &Path, count: &mut usize) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                walk(&path, count);
            } else if meta.is_file() {
                *count += 1;
            }
        }
    }
    let mut count = 0usize;
    walk(
        &internal_dir(root).join(kp_domain::vault_paths::BACKUP_DIR),
        &mut count,
    );
    count
}

pub(crate) fn internal_data_preview_impl(state: &AppState) -> Result<InternalDataPreview, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let trash_items = kp_domain::trash_list::list_trash(&root, None)
        .map_err(KpError)?
        .total;
    let backup_entries = count_backup_entries(&root);
    Ok(InternalDataPreview {
        trash_items,
        backup_entries,
        total_entries: trash_items + backup_entries,
    })
}

/// 删除 `.knowlpad/` 的纯文件操作（便于单测；不含数据库生命周期）。
fn remove_internal_dir(root: &Path) -> Result<(), AppError> {
    let dir = internal_dir(root);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| {
            AppError::IoFailure(format!(
                "删除 .knowlpad 失败：{e}；本地数据**可能已部分删除**，请重试或重启应用后再检查回收站/备份"
            ))
        })?;
    }
    Ok(())
}

/// 关闭当前 Vault → 删除 `.knowlpad/` → 重建并重新打开（不含后台对账/监听，便于单测）。
///
/// 失败处理：删除失败时尽量恢复打开原 Vault（索引仍在），避免用户停在“库已关闭”的悬空态；
/// 若删除成功但重新打开失败，返回错误并由前端展示（不会留下半删除的回收站）。
fn reset_current_vault(state: &AppState, root: &Path) -> Result<VaultInfo, KpError> {
    state.stop_watcher();
    close_current(state);
    if let Err(err) = remove_internal_dir(root) {
        if let Ok(prepared) = prepare_vault(root, false) {
            let _ = activate_vault(state, prepared);
        }
        return Err(KpError(err));
    }
    let prepared = prepare_vault(root, false).map_err(KpError)?;
    activate_vault(state, prepared).map_err(KpError)
}

/// 关闭当前 Vault → 删除 `.knowlpad/` → 重建/重新打开 → 启动后台对账/监听。
pub(crate) fn internal_data_reset_impl(
    state: &AppState,
    app: &AppHandle,
) -> Result<VaultInfo, KpError> {
    let root = state
        .current_root()
        .ok_or(KpError(AppError::VaultNotOpen))?;
    let info = reset_current_vault(state, &root)?;
    reconcile_after_open(state, app);
    Ok(info)
}

#[tauri::command]
pub async fn internal_data_preview(
    state: State<'_, AppState>,
) -> Result<InternalDataPreview, KpError> {
    internal_data_preview_impl(&state)
}

#[tauri::command]
pub async fn internal_data_reset(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<VaultInfo, KpError> {
    internal_data_reset_impl(&state, &app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_counts_backup_files_and_ignores_symlinks() {
        let dir = tempfile::tempdir().expect("temp");
        let root = dir.path();
        let backup = internal_dir(root)
            .join(kp_domain::vault_paths::BACKUP_DIR)
            .join("stamp");
        std::fs::create_dir_all(backup.join("nested")).expect("mkdir");
        std::fs::write(backup.join("one.bak"), b"1").expect("write");
        std::fs::write(backup.join("nested/two.bak"), b"2").expect("write");
        assert_eq!(count_backup_entries(root), 2);
    }

    #[test]
    fn remove_internal_dir_is_idempotent_and_preserves_notes() {
        let dir = tempfile::tempdir().expect("temp");
        let root = dir.path();
        let internal = internal_dir(root);
        std::fs::create_dir_all(internal.join("trash")).expect("mkdir");
        std::fs::write(root.join("note.md"), "# 保留").expect("write");
        std::fs::write(internal.join("trash/x"), "x").expect("write");
        remove_internal_dir(root).expect("删除");
        assert!(!internal.exists());
        assert_eq!(
            std::fs::read_to_string(root.join("note.md")).unwrap(),
            "# 保留"
        );
        remove_internal_dir(root).expect("再次删除幂等");
    }

    /// 在当前 Vault 下放入 1 个回收站条目与 2 个备份文件，并让 Vault 处于已打开状态。
    fn open_seeded_vault(root: &Path) -> AppState {
        std::fs::write(root.join("note.md"), "# 保留\n").expect("write note");
        let state = AppState::new();
        let prepared = prepare_vault(root, false).expect("prepare");
        activate_vault(&state, prepared).expect("activate");
        let rel = ".knowlpad/trash/2026-12/a.md".to_string();
        std::fs::create_dir_all(root.join(".knowlpad/trash/2026-12")).expect("trash dir");
        std::fs::write(root.join(&rel), "a").expect("trash file");
        let rec = kp_domain::trash_manifest::TrashRecord {
            id: "a".into(),
            original_rel_path: "a.md".into(),
            is_dir: false,
            deleted_at_ms: 1,
            trash_rel_path: rel,
            batch: false,
        };
        kp_domain::trash_manifest::append_intent(root, &rec).expect("intent");
        kp_domain::trash_manifest::append_commit(root, "a").expect("commit");
        let backup = internal_dir(root)
            .join(kp_domain::vault_paths::BACKUP_DIR)
            .join("conflict-1");
        std::fs::create_dir_all(backup.join("notes")).expect("backup dir");
        std::fs::write(backup.join("note.md"), "old").expect("backup 1");
        std::fs::write(backup.join("notes/old.md"), "old2").expect("backup 2");
        state
    }

    #[test]
    fn preview_requires_open_vault() {
        let state = AppState::new();
        let err = internal_data_preview_impl(&state).expect_err("未打开 Vault 应拒绝");
        assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
    }

    #[test]
    fn preview_counts_real_trash_items_and_backup_files() {
        let dir = tempfile::tempdir().expect("temp");
        let state = open_seeded_vault(dir.path());
        let p = internal_data_preview_impl(&state).expect("preview");
        assert_eq!(p.trash_items, 1, "回收站清单条目数");
        assert_eq!(p.backup_entries, 2, "备份普通文件数");
        assert_eq!(p.total_entries, 3, "合计待删条目");
    }

    #[test]
    fn reset_clears_internal_data_and_reopens_current_vault() {
        let dir = tempfile::tempdir().expect("temp");
        let root = dir.path();
        let state = open_seeded_vault(root);
        let old_id = state.current_vault_id();
        let info = reset_current_vault(&state, root).expect("reset");
        assert_eq!(info.vault_id, old_id, "重开同一注册 Vault");
        // current_root 经 PathGuard 规范化（Windows 上 tempdir 可能含 8.3 短名，如 RUNNER~1）；
        // 不能拿未规范化的 tempdir 字面路径直接比较（CI Windows 冒烟实测）。
        let canonical_root = kp_domain::path_guard::PathGuard::new(root)
            .expect("guard")
            .canonical_root()
            .to_path_buf();
        assert_eq!(
            state.current_root().as_deref(),
            Some(canonical_root.as_path())
        );
        assert!(state.index_db().is_some(), "索引库重新打开");
        assert_eq!(
            std::fs::read_to_string(root.join("note.md")).unwrap(),
            "# 保留\n",
            "只删除 .knowlpad，笔记保留"
        );
        let after = internal_data_preview_impl(&state).expect("preview after");
        assert_eq!(after.total_entries, 0, "回收站与备份均已删除");
        // 回收站为空时同样可重置（两种前提之空前提）
        reset_current_vault(&state, root).expect("reset empty");
        assert_eq!(
            internal_data_preview_impl(&state)
                .expect("again")
                .total_entries,
            0
        );
    }
}
