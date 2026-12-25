//! 跨进程的回收站 manifest 追加写锁（DEBT 类补强；process 内 mutex 之外的 OS 锁）。
use crate::error::AppError;
use crate::trash_manifest::manifest_path;
use std::fs::{self, File, OpenOptions};
use std::path::Path;

pub(crate) struct ManifestLock {
    _file: File,
}

/// 对 `.knowlpad/trash/manifest.lock` 取独占 OS 锁；File 释放即解锁。
/// 写 append（intent/commit/abort/restore/purge）前调用，防止两个进程同时追加/迁移。
pub(crate) fn lock_manifest(root: &Path) -> Result<ManifestLock, AppError> {
    let path = manifest_path(root).with_extension("lock");
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.lock()?;
    Ok(ManifestLock { _file: file })
}
