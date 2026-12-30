//! 启动恢复上次 Vault 与「启动失效 Vault」引导状态（AC-VAULT-02 / FR-VAULT-08）。
//!
//! 为什么从 `vault_lifecycle.rs` 拆出：生命周期核心文件已接近 CODE-11 的 200 SLOC 警告线；
//! 启动恢复（可区分结果）与「重新定位/移除」清理是独立关注点，拆开后两边都在线内。
//! 不变量：路径失效或打开失败时**绝不创建目录、不修改注册表**；失效信息只记入 AppState，
//! 由 `system_info.lastVaultUnavailable` 透出给欢迎页。

use super::vault_lifecycle::{activate_vault, close_current, prepare_vault};
use super::vault_types::VaultInfo;
use crate::state::{AppState, StartupVaultFailure};
use kp_domain::error::AppError;
use std::path::{Path, PathBuf};

/// 启动失效原因的机器可读值（契约 `system_info.lastVaultUnavailable.reason`）。
pub(crate) const REASON_PATH_UNAVAILABLE: &str = "path_unavailable";
pub(crate) const REASON_OPEN_FAILED: &str = "open_failed";

/// AC-VAULT-02 原文口径的失效提示（后端启动恢复与前端点击已注册失效 Vault 共用同一文案模板）。
pub(crate) fn vault_path_unavailable_message(name: &str, abs_path: &str) -> String {
    format!("无法访问知识库「{name}」，路径「{abs_path}」不存在或不可访问")
}

/// 路径存在但无法打开（权限、索引库损坏等）：同样带名称与路径，但不谎称「不存在」。
pub(crate) fn vault_open_failed_message(name: &str, abs_path: &str) -> String {
    format!("无法访问知识库「{name}」，路径「{abs_path}」存在但无法打开；请检查访问权限或重启应用后重试")
}

/// 启动恢复上次 Vault 的结果（AC-VAULT-02 / FR-VAULT-08）：
/// 把「未开启 / 无记录 / 路径失效 / 打开失败」区分开，让启动路径不靠日志猜原因。
#[derive(Debug)]
pub(crate) enum RestoreOutcome {
    /// 成功恢复并已激活。
    Restored(VaultInfo),
    /// 用户关闭了「启动恢复上次 Vault」（FR-VAULT-06 偏好）。
    Disabled,
    /// 没有上次打开记录。
    NoRecord,
    /// 上次 Vault 路径不存在或不是目录（不创建目录、不修改注册表）。
    PathUnavailable,
    /// 路径存在但打开失败（权限、索引库损坏等）。
    OpenFailed,
    /// 全局库不可用或读取恢复信息失败，无法判断。
    Unavailable,
}

/// 用户处理掉启动失效的 Vault（重新定位/移除/打开成功）后清掉启动提示；
/// 仅当失败记录指向同一个 vault_id 时清除，避免误清别的状态。
pub(crate) fn forget_startup_vault_failure(state: &AppState, vault_id: i64) {
    if state.startup_vault_failure().map(|f| f.vault_id) == Some(vault_id) {
        state.clear_startup_vault_failure();
    }
}

/// 从注册表移除（AC-VAULT-04：仅删除注册记录，绝不触碰磁盘）。
/// 若移除的是当前打开的 Vault，则关闭连接并作废旧索引警告；返回注册记录是否确实存在。
pub(crate) fn remove_registered_vault(state: &AppState, vault_id: i64) -> Result<bool, AppError> {
    let Some(global) = state.global_db() else {
        return Err(AppError::db("访问知识库注册表"));
    };
    let removed = crate::storage::global::remove_vault(&global, vault_id)?;
    forget_startup_vault_failure(state, vault_id);
    if state.current_vault_id() == Some(vault_id) {
        close_current(state);
        state.set_index_warnings(Vec::new());
    }
    Ok(removed)
}

/// 启动恢复（FR-VAULT-06）：尝试重新打开上次的 Vault。
///
/// 语义（AC-VAULT-02 / FR-VAULT-08）：
/// - 路径失效或打开失败时**绝不创建目录、不修改注册表**，把可区分结果返回给启动路径，
///   并把「名称/路径/原因/文案」记进 AppState，由 `system_info` 透出给欢迎页；
/// - 用户未开启恢复 / 无记录时同样如实区分，不产生失败提示。
pub(crate) fn restore_last_vault(state: &AppState) -> RestoreOutcome {
    // 每轮恢复尝试先清旧提示，避免上一次失败残留在 system_info 里。
    state.clear_startup_vault_failure();
    let Some(global) = state.global_db() else {
        return RestoreOutcome::Unavailable;
    };
    match crate::storage::global::restore_last_enabled(&global) {
        Ok(true) => {}
        Ok(false) => {
            tracing::info!("已关闭「启动恢复上次 Vault」，跳过");
            return RestoreOutcome::Disabled;
        }
        Err(err) => {
            tracing::warn!(error = %err, "读取恢复开关失败，按默认（恢复）处理");
        }
    }
    let row = match crate::storage::global::last_vault(&global) {
        Ok(Some(row)) => row,
        Ok(None) => return RestoreOutcome::NoRecord,
        Err(err) => {
            tracing::warn!(error = %err, "读取上次 Vault 失败");
            return RestoreOutcome::Unavailable;
        }
    };

    let name = if row.display_name.trim().is_empty() {
        Path::new(&row.abs_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "Vault".to_string())
    } else {
        row.display_name.clone()
    };

    let path = PathBuf::from(&row.abs_path);
    if !path.is_dir() {
        // 不创建目录、不修改注册表——是否「重新定位/移除」由用户决定
        let message = vault_path_unavailable_message(&name, &row.abs_path);
        state.set_startup_vault_failure(StartupVaultFailure {
            vault_id: row.id,
            name: name.clone(),
            abs_path: row.abs_path.clone(),
            reason: REASON_PATH_UNAVAILABLE,
            message,
        });
        tracing::warn!(vault_id = row.id, "上次 Vault 路径已失效，跳过自动恢复");
        return RestoreOutcome::PathUnavailable;
    }
    match prepare_vault(&path, false).and_then(|prepared| activate_vault(state, prepared)) {
        Ok(info) => {
            tracing::info!(vault_id = row.id, "已恢复上次打开的 Vault");
            RestoreOutcome::Restored(info)
        }
        Err(err) => {
            let message = vault_open_failed_message(&name, &row.abs_path);
            state.set_startup_vault_failure(StartupVaultFailure {
                vault_id: row.id,
                name: name.clone(),
                abs_path: row.abs_path.clone(),
                reason: REASON_OPEN_FAILED,
                message,
            });
            tracing::warn!(error = %err, vault_id = row.id, "恢复上次 Vault 失败");
            RestoreOutcome::OpenFailed
        }
    }
}
