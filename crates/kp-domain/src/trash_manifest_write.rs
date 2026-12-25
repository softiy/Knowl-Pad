//! 回收站清单的追加写、旧格式迁移与启动恢复（M7 D-68，FR-TRASH-02/12）。
use crate::error::AppError;
use crate::trash_manifest::{
    is_legacy_array, manifest_error, manifest_path, read_manifest, TrashRecord,
};
use crate::trash_manifest_lock::lock_manifest;
use serde_json::Value;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Mutex;

const MANIFEST_VERSION: u8 = 1;
static MANIFEST_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Default)]
pub struct RecoveryReport {
    pub committed: Vec<String>,
    pub aborted: Vec<String>,
    pub warnings: Vec<String>,
}

fn with_kind(mut value: Value, kind: &str) -> Result<String, AppError> {
    let obj = value
        .as_object_mut()
        .ok_or_else(|| manifest_error("序列化失败"))?;
    obj.insert("v".into(), Value::from(MANIFEST_VERSION));
    obj.insert("kind".into(), Value::from(kind));
    serde_json::to_string(&value).map_err(|_| manifest_error("序列化失败"))
}

fn intent_line(record: &TrashRecord) -> Result<String, AppError> {
    let value = serde_json::to_value(record).map_err(|_| manifest_error("序列化失败"))?;
    with_kind(value, "intent")
}

fn ref_line(kind: &str, id: &str) -> Result<String, AppError> {
    with_kind(serde_json::json!({ "id": id }), kind)
}

/// 旧 JSON 数组一次性迁移成 intent+commit 的 JSONL（之后只追加）。
fn prepare_append(root: &Path) -> Result<(), AppError> {
    let path = manifest_path(root);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    if !is_legacy_array(&bytes) {
        return Ok(());
    }
    let old: Vec<TrashRecord> =
        serde_json::from_slice(&bytes).map_err(|_| manifest_error("格式异常，无法迁移旧数组"))?;
    let mut out = String::new();
    for rec in &old {
        out.push_str(&intent_line(rec)?);
        out.push('\n');
        out.push_str(&ref_line("commit", &rec.id)?);
        out.push('\n');
    }
    crate::note_io::atomic_write(&path, out.as_bytes())?;
    Ok(())
}

fn sync_parent(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn append_raw(root: &Path, line: &str) -> Result<(), AppError> {
    let path = manifest_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(&path)?;
    if file.metadata()?.len() > 0 {
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0u8; 1];
        file.read_exact(&mut last)?;
        if last[0] != b'\n' {
            file.write_all(b"\n")?;
        }
    }
    file.write_all(line.as_bytes())?;
    file.write_all(b"\n")?;
    file.flush()?;
    file.sync_all()?;
    drop(file);
    sync_parent(&path);
    Ok(())
}

/// 先追加 intent 并 fsync；调用方必须在返回成功后才移动实体。
pub fn append_intent(root: &Path, record: &TrashRecord) -> Result<(), AppError> {
    let _guard = MANIFEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = lock_manifest(root)?;
    prepare_append(root)?;
    append_raw(root, &intent_line(record)?)
}

fn append_event(root: &Path, id: &str, kind: &str) -> Result<(), AppError> {
    let _guard = MANIFEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _file_lock = lock_manifest(root)?;
    prepare_append(root)?;
    append_raw(root, &ref_line(kind, id)?)
}

pub fn append_commit(root: &Path, id: &str) -> Result<(), AppError> {
    append_event(root, id, "commit")
}

pub fn append_abort(root: &Path, id: &str) -> Result<(), AppError> {
    append_event(root, id, "abort")
}

/// 恢复成功后移出回收站清单。
pub fn append_restore(root: &Path, id: &str) -> Result<(), AppError> {
    append_event(root, id, "restore")
}

/// 彻底删除（单删/清空/过期）成功后移出回收站清单。
pub fn append_purge(root: &Path, id: &str) -> Result<(), AppError> {
    append_event(root, id, "purge")
}

/// 启动恢复：只有 intent 时按实体实况补 commit / abort；无法判定的保留并告警，不删数据。
pub fn recover_manifest(root: &Path) -> Result<RecoveryReport, AppError> {
    let state = read_manifest(root)?;
    let mut report = RecoveryReport {
        warnings: state.warnings.clone(),
        ..RecoveryReport::default()
    };
    for (id, rec) in &state.pending {
        let original = root.join(&rec.original_rel_path);
        let trashed = root.join(&rec.trash_rel_path);
        match (original.exists(), trashed.exists()) {
            (false, true) => {
                append_commit(root, id)?;
                report.committed.push(id.clone());
            }
            (true, false) => {
                append_abort(root, id)?;
                report.aborted.push(id.clone());
            }
            _ if rec.batch && original.is_dir() && trashed.is_dir() => {
                // 只有可取消批删除才会出现半批窗口；普通目录 pending 两边都在仍必须告警不动。
                // 逐项移回原处（不覆盖已有文件）并追加 abort；失败则保留待人工核对。
                match crate::trash_batch_rollback::rollback_partial_batch(root, rec) {
                    Ok(()) => report.aborted.push(id.clone()),
                    Err(err) => report.warnings.push(format!(
                        "回收站未决批删除 {id} 回滚失败（{}），保留待人工核对",
                        err.code()
                    )),
                }
            }
            _ => report.warnings.push(format!(
                "回收站未决项 {id}：原位置与回收站实体现况无法判定，保留待人工核对"
            )),
        }
    }
    Ok(report)
}
