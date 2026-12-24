//! 回收站命令的 IPC 入参（PRD §5.3.8.1；camelCase）。
use kp_domain::error::AppError;
use kp_domain::trash_restore::RestorePolicy;
use serde::Deserialize;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TrashListArgs {
    pub page: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum RestoreConflictArg {
    Named(String),
    TargetDir {
        #[serde(rename = "targetDir")]
        target_dir: String,
    },
}

impl RestoreConflictArg {
    pub fn into_policy(self) -> Result<RestorePolicy, AppError> {
        match self {
            RestoreConflictArg::Named(name) if name == "fail" => Ok(RestorePolicy::Fail),
            RestoreConflictArg::Named(name) if name == "renameNew" => Ok(RestorePolicy::RenameNew),
            RestoreConflictArg::TargetDir { target_dir } => {
                Ok(RestorePolicy::TargetDir(target_dir))
            }
            _ => Err(AppError::IoFailure(
                "未知的恢复冲突策略，请重新选择后再试".to_string(),
            )),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashRestoreArgs {
    pub trash_id: String,
    pub on_conflict: Option<RestoreConflictArg>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashIdArgs {
    pub trash_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashBatchArgs {
    pub rel_path: String,
    pub recursive: bool,
    pub operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashCancelArgs {
    pub operation_id: String,
}
