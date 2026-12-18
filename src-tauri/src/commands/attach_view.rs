//! 附件域的 IPC 形状（PRD §5.3.2 / §5.3.2.1；M6 批次 0/4，勘误 D-58）。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub rel_path: String,
    pub name: String,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub renamed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSearchArgs {
    pub query: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentImportArgs {
    /// 用户拖入/选择的外部文件绝对路径（SEC-02 明示例外：只读来源，永远不是写入目标）。
    pub source: String,
    pub target_dir: Option<String>,
    /// 缺省 renameNew；cancel 遇同名报错；overwrite 永远拒绝（FR-ATTACH-05）。
    pub on_conflict: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentOpenArgs {
    pub rel_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentPasteImageArgs {
    pub bytes_b64: String,
    pub ext: String,
    pub target_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUnreferencedItem {
    pub rel_path: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
}
