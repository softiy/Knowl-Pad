//! 回收站清单的 JSONL 读取与类型（M7 D-68，FR-TRASH-02/12）。
//!
//! 每行一个 JSON 对象；读取按行独立解析，单行损坏只进 `warnings`。
use crate::error::AppError;
use crate::vault_paths::{INTERNAL_DIR, TRASH_DIR, TRASH_MANIFEST};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// 一条回收站实体的持久字段。IPC 的 `TrashItem` 还会从磁盘补 `sizeBytes`/`childCount`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashRecord {
    pub id: String,
    pub original_rel_path: String,
    pub is_dir: bool,
    pub deleted_at_ms: i64,
    pub trash_rel_path: String,
    /// D-68：可取消批删除的顶层 intent；普通删除/旧记录缺省 false。启动恢复仅对该标记走半批回滚。
    #[serde(default)]
    pub batch: bool,
}

/// 读取结果：已提交项、未决 intent、坏行等告警。
#[derive(Debug, Default)]
pub struct ManifestState {
    pub items: BTreeMap<String, TrashRecord>,
    pub pending: BTreeMap<String, TrashRecord>,
    pub warnings: Vec<String>,
}

pub fn manifest_path(root: &Path) -> PathBuf {
    root.join(INTERNAL_DIR).join(TRASH_DIR).join(TRASH_MANIFEST)
}

pub(crate) fn manifest_error(what: &str) -> AppError {
    AppError::IoFailure(format!("回收站清单{what}"))
}

fn warn(state: &mut ManifestState, line_no: usize, what: &str) {
    state
        .warnings
        .push(format!("回收站清单第 {line_no} 行{what}，已跳过"));
}

fn apply_line(raw: &str, state: &mut ManifestState, line_no: usize) {
    let value: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => return warn(state, line_no, "损坏"),
    };
    let Some(obj) = value.as_object() else {
        return warn(state, line_no, "不是对象");
    };
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let id = obj.get("id").and_then(Value::as_str).map(str::to_string);
    match (kind.as_str(), id) {
        ("intent", _) => match serde_json::from_value::<TrashRecord>(value) {
            Ok(rec) => {
                state.pending.insert(rec.id.clone(), rec);
            }
            Err(_) => warn(state, line_no, "intent 字段不完整"),
        },
        ("commit", Some(id)) => {
            if let Some(rec) = state.pending.remove(&id) {
                state.items.insert(id, rec);
            } else if !state.items.contains_key(&id) {
                warn(state, line_no, "commit 没有对应 intent");
            }
        }
        ("abort", Some(id)) => {
            state.pending.remove(&id);
        }
        ("restore" | "purge", Some(id)) => {
            state.items.remove(&id);
        }
        _ => warn(state, line_no, "记录类型或 id 非法"),
    }
}

pub(crate) fn is_legacy_array(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .and_then(|i| bytes.get(i))
        == Some(&b'[')
}

/// 读清单。旧 JSON 数组仍可读；JSONL 坏行逐条降级。
pub fn read_manifest(root: &Path) -> Result<ManifestState, AppError> {
    let path = manifest_path(root);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ManifestState::default())
        }
        Err(err) => return Err(err.into()),
    };
    let mut state = ManifestState::default();
    if is_legacy_array(&bytes) {
        let old: Vec<TrashRecord> = serde_json::from_slice(&bytes)
            .map_err(|_| manifest_error("格式异常，无法读取旧数组"))?;
        for rec in old {
            state.items.insert(rec.id.clone(), rec);
        }
        return Ok(state);
    }
    let text = String::from_utf8_lossy(&bytes);
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if !line.is_empty() {
            apply_line(line, &mut state, index + 1);
        }
    }
    Ok(state)
}

pub use crate::trash_manifest_write::{
    append_abort, append_commit, append_intent, append_purge, append_restore, recover_manifest,
    RecoveryReport,
};
