//! 回收站列表（M7 FR-TRASH-03 / Q3）：只读取 manifest + 实体元数据，不依赖 index.db。
use crate::error::AppError;
use crate::trash_manifest::{read_manifest, TrashRecord};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

pub const TRASH_PAGE_SIZE: u32 = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub trash_id: String,
    pub original_rel_path: String,
    pub deleted_at_ms: i64,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub child_count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub items: Vec<TrashItem>,
    pub total: usize,
    pub page: u32,
    pub page_size: u32,
    pub warnings: Vec<String>,
}

/// 只认 `.knowlpad/trash/<bucket>/<name>` 形状的存储路径（清单可能被手工改坏）。
pub(crate) fn safe_trash_abs(root: &Path, record: &TrashRecord) -> Option<PathBuf> {
    let rel = record.trash_rel_path.replace('\\', "/");
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() < 4
        || parts[0] != ".knowlpad"
        || parts[1] != "trash"
        || parts
            .iter()
            .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return None;
    }
    Some(root.join(rel))
}

fn dir_stats(dir: &Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut count = 0u64;
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        count += 1;
        if kind.is_dir() {
            let (child_bytes, child_count) = dir_stats(&entry.path());
            bytes += child_bytes;
            count += child_count;
        } else if kind.is_file() {
            if let Ok(meta) = entry.metadata() {
                bytes += meta.len();
            }
        }
    }
    (bytes, count)
}

fn item_for(root: &Path, rec: &TrashRecord, warnings: &mut Vec<String>) -> TrashItem {
    let mut size_bytes = 0u64;
    let mut child_count = 0u64;
    match safe_trash_abs(root, rec) {
        None => warnings.push(format!("回收站条目 {} 的存储路径非法，已忽略", rec.id)),
        Some(path) => match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                let (bytes, count) = dir_stats(&path);
                size_bytes = bytes;
                child_count = count;
            }
            Ok(meta) if meta.is_file() => size_bytes = meta.len(),
            _ => warnings.push(format!("回收站条目 {} 的实体缺失或不可读", rec.id)),
        },
    }
    TrashItem {
        trash_id: rec.id.clone(),
        original_rel_path: rec.original_rel_path.clone(),
        deleted_at_ms: rec.deleted_at_ms,
        is_dir: rec.is_dir,
        size_bytes,
        child_count,
    }
}

/// `trash_list` 的领域实现：按删除时间降序（id 升序破同）分页，固定每页 50。
pub fn list_trash(root: &Path, page: Option<u32>) -> Result<TrashPage, AppError> {
    let state = read_manifest(root)?;
    let mut records: Vec<TrashRecord> = state.items.into_values().collect();
    records.sort_by(|a, b| {
        b.deleted_at_ms
            .cmp(&a.deleted_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    let total = records.len();
    let page = page.unwrap_or(1).max(1);
    let size = TRASH_PAGE_SIZE as usize;
    let start = (page as usize - 1).saturating_mul(size).min(total);
    let end = start.saturating_add(size).min(total);
    let mut warnings = state.warnings;
    let items = records[start..end]
        .iter()
        .map(|rec| item_for(root, rec, &mut warnings))
        .collect();
    Ok(TrashPage {
        items,
        total,
        page,
        page_size: TRASH_PAGE_SIZE,
        warnings,
    })
}
