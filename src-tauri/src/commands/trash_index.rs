//! 回收站/删除后的确定性索引刷新：不再只靠异步 watcher 的偶然时序。
use crate::index_watch::{apply_changes, is_markdown, Change};
use crate::index_watch_events::{FsCreated, FsRemoved};
use crate::storage::pool::DbPool;
use kp_domain::error::AppError;
use std::path::Path;
use tauri::{AppHandle, Emitter};

/// 删除后取索引中仍存在的命中路径快照（含子树）。必须在删除前已索引过才能查到。
pub fn delete_changes(pool: &DbPool, rel_path: &str) -> Result<Vec<Change>, AppError> {
    let sql = "SELECT rel_path FROM file WHERE rel_path = ?1 OR (length(rel_path) > length(?1) AND substr(rel_path, 1, length(?1) + 1) = ?1 || '/')";
    let paths = pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| AppError::db(&format!("准备删除索引查询：{e}")))?;
        let rows = stmt
            .query_map(rusqlite::params![rel_path], |r| r.get::<_, String>(0))
            .map_err(|e| AppError::db(&format!("查询删除索引路径：{e}")))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| AppError::db(&format!("读取删除索引路径：{e}")))?);
        }
        Ok(out)
    })?;
    Ok(paths.into_iter().map(Change::Removed).collect())
}

/// 恢复后按磁盘实况列出应增量新建的路径（目录则递归列文件；忽略遍历同源目录）。
pub fn restore_changes(root: &Path, rel_path: &str) -> Result<Vec<Change>, AppError> {
    let abs = root.join(rel_path);
    let Ok(meta) = std::fs::metadata(&abs) else {
        return Ok(Vec::new());
    };
    if meta.is_file() {
        return Ok(vec![Change::Created(rel_path.to_string())]);
    }
    if !meta.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    collect_files(root, &abs, &mut out)?;
    out.sort();
    Ok(out.into_iter().map(Change::Created).collect())
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), AppError> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        if crate::index_watch_paths::is_ignored(root, &path) {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_dir() {
            collect_files(root, &path, out)?;
        } else if ft.is_file() || ft.is_symlink() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| AppError::PathOutsideVault)?
                .to_string_lossy()
                .replace('\\', "/");
            out.push(rel);
        }
    }
    Ok(())
}

fn emit_removed(app: &AppHandle, changes: &[Change]) {
    for change in changes {
        if let Change::Removed(rel) = change {
            let _ = app.emit(
                "kp://fs/removed",
                FsRemoved {
                    rel_path: rel.clone(),
                },
            );
        }
    }
}

fn emit_created(app: &AppHandle, changes: &[Change]) {
    for change in changes {
        if let Change::Created(rel) = change {
            let kind = if is_markdown(rel) { "note" } else { "file" };
            let _ = app.emit(
                "kp://fs/created",
                FsCreated {
                    rel_path: rel.clone(),
                    kind: kind.to_string(),
                },
            );
        }
    }
}

/// 普通删除/批删除成功后：先做一次同步索引删除 + fs/removed 事件。失败只警告，watcher 仍可能补上。
pub fn sync_deleted(app: &AppHandle, pool: &DbPool, root: &Path, rel_path: &str) {
    match delete_changes(pool, rel_path) {
        Ok(changes) if changes.is_empty() => {}
        Ok(changes) => {
            if let Err(err) = apply_changes(pool, root, &changes, |c| emit_removed(app, c)) {
                tracing::warn!(error = %err, "删除后同步索引失败，等待 watcher 补偿");
            }
        }
        Err(err) => tracing::warn!(error = %err, "删除后查询索引路径失败，等待 watcher 补偿"),
    }
}

/// 回收站恢复成功后：会直接走增量索引（含链接裁决），并发出 fs/created；失败只警告。
pub fn sync_restored(app: &AppHandle, pool: &DbPool, root: &Path, rel_path: &str) {
    match restore_changes(root, rel_path) {
        Ok(changes) if changes.is_empty() => {}
        Ok(changes) => {
            if let Err(err) = apply_changes(pool, root, &changes, |c| emit_created(app, c)) {
                tracing::warn!(error = %err, "恢复后同步索引失败，等待 watcher 补偿");
            }
        }
        Err(err) => tracing::warn!(error = %err, "恢复后枚举索引路径失败，等待 watcher 补偿"),
    }
}
