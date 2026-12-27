//! 文件名合法性校验（FR-FILE-12）——从 file_tree.rs 拆出，守住 CODE-11 文件长度线。
use crate::error::AppError;
use crate::path_guard::validate_segment;

/// 文件名合法性校验结果（FR-FILE-12）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameValidation {
    pub valid: bool,
    /// 非法原因：**中文、具体、可操作**（ERR-02）
    pub reason: Option<String>,
}

/// 校验单个文件名（不是路径）：拒绝非法字符、控制字符、首尾空格/点号、Windows 保留名、编码穿越。
pub fn validate_name(name: &str) -> NameValidation {
    match validate_segment(name) {
        Ok(()) => NameValidation {
            valid: true,
            reason: None,
        },
        Err(err) => NameValidation {
            valid: false,
            reason: Some(reason_of(&err)),
        },
    }
}

/// 从领域错误中提取**面向用户**的中文原因。
fn reason_of(err: &AppError) -> String {
    match err {
        AppError::InvalidFilename(detail) => detail.clone(),
        AppError::PathEscapeDeny => "文件名含编码后的路径穿越序列，已被拒绝".to_string(),
        other => other.to_string(),
    }
}
