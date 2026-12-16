//! 全量索引的**准备阶段**（读盘 / 指纹 / 解析 / 分词 / 并行 worker）与 chunk 写入辅助。
//!
//! 从 `index_bulk.rs` 拆出（CODE-11 的 200 SLOC 预警线）：编排与策略留在 `index_bulk.rs`，
//! 这里只放「准备一个文件 / 准备一个 chunk / 写一个 chunk」的纯实现。

use std::path::Path;
use std::time::Duration;

use rusqlite::{params, Connection};

use kp_domain::error::AppError;
use kp_domain::md_parse::ParsedNote;
use kp_domain::tokenize;

use crate::index_engine::{
    delete_old_rows, index_file_mode_collect, insert_file_row, parse_with_timeout, FileOutcome,
    IndexMode,
};
use crate::index_profile::{start, stop, Phase};
use crate::index_scan::{content_fingerprint, kind_of, mtime_ms, ScanEntry};
use crate::index_sql;
use crate::index_tag_batch::TagBatch;
use crate::index_write::insert_note_derived;

/// 并行解析线程上限（PERF-04：默认 CPU 核数 - 1；上限 8 防止单批内存放大）。
pub(crate) fn parse_workers() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().saturating_sub(1))
        .unwrap_or(1)
        .clamp(1, 8)
}

/// 单文件在进入写事务前的纯准备结果（CPU / IO 阶段已在工作线程完成）。
pub(crate) struct PreparedItem {
    entry: ScanEntry,
    fingerprint: String,
    now: i64,
    note: Option<ParsedNote>,
    indexed_text: String,
    timed_out: bool,
}

/// 单个文件的准备：读盘 → 指纹 → 解析 → 分词（与 `index_file_mode_collect` 的 Force 路径同序同判）。
fn prepare_one(
    root: &Path,
    entry: &ScanEntry,
    parse_timeout: Duration,
) -> Result<PreparedItem, AppError> {
    crate::index_profile::count_file();
    let abs = root.join(&entry.rel_path);
    let kind = kind_of(&entry.rel_path);
    let is_note = kind == "note";
    let t = start();
    let bytes = std::fs::read(&abs).map_err(AppError::from)?;
    stop(t, Phase::Read);
    let t = start();
    let fingerprint = content_fingerprint(&bytes);
    stop(t, Phase::Fingerprint);
    let mut item = PreparedItem {
        entry: entry.clone(),
        fingerprint,
        now: 0,
        note: None,
        indexed_text: String::new(),
        timed_out: false,
    };
    if is_note {
        let t = start();
        let parsed = match parse_with_timeout(&bytes, parse_timeout) {
            Ok(parsed) => parsed,
            Err(_) => {
                stop(t, Phase::Parse);
                tracing::warn!(
                    rel_path = %entry.rel_path,
                    timeout_secs = parse_timeout.as_secs(),
                    "单文件解析超时，已跳过（SEC-03 / DEBT-32）"
                );
                item.timed_out = true;
                return Ok(item);
            }
        };
        stop(t, Phase::Parse);
        let t = start();
        let text = tokenize::for_index(&parsed.plain_text);
        stop(t, Phase::Tokenize);
        item.note = Some(parsed);
        item.indexed_text = text;
    }
    item.now = mtime_ms(&abs).max(1);
    Ok(item)
}

/// 准备一个 chunk：Force 且规模足够大时按 `workers` 个线程并行；否则串行。结果保持 chunk 原顺序。
pub(crate) fn prepare_chunk(
    root: &Path,
    chunk: &[ScanEntry],
    parse_timeout: Duration,
    workers: usize,
) -> Result<Vec<PreparedItem>, AppError> {
    if workers <= 1 || chunk.len() <= 1 {
        return chunk
            .iter()
            .map(|entry| prepare_one(root, entry, parse_timeout))
            .collect();
    }
    let per = chunk.len().div_ceil(workers).max(1);
    let mut groups: Vec<Result<Vec<PreparedItem>, AppError>> = Vec::new();
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for slice in chunk.chunks(per) {
            handles.push(scope.spawn(move || -> Result<Vec<PreparedItem>, AppError> {
                slice
                    .iter()
                    .map(|entry| prepare_one(root, entry, parse_timeout))
                    .collect()
            }));
        }
        for handle in handles {
            groups.push(
                handle
                    .join()
                    .unwrap_or_else(|_| Err(AppError::db("索引解析线程异常退出"))),
            );
        }
    });
    let mut out = Vec::with_capacity(chunk.len());
    for group in groups {
        out.extend(group?);
    }
    Ok(out)
}

/// 在独立线程上准备下一个 chunk（与当前 chunk 的写库重叠，隐藏 CPU 侧等待；结果顺序不变）。
pub(crate) fn spawn_prepare(
    root: &Path,
    chunk: &[ScanEntry],
    parse_timeout: Duration,
    workers: usize,
) -> std::thread::JoinHandle<Result<Vec<PreparedItem>, AppError>> {
    let root_owned = root.to_path_buf();
    let chunk_owned = chunk.to_vec();
    std::thread::spawn(move || prepare_chunk(&root_owned, &chunk_owned, parse_timeout, workers))
}
/// 写一个已准备好的文件；事务与标签 flush 由调用方负责（与串行路径同一边界）。
fn write_one(
    conn: &Connection,
    item: &PreparedItem,
    tags: &mut TagBatch,
) -> Result<FileOutcome, AppError> {
    if item.timed_out {
        return Ok(FileOutcome::TimedOut);
    }
    let kind = kind_of(&item.entry.rel_path);
    let is_note = kind == "note";
    delete_old_rows(conn, &item.entry.rel_path)?;
    let file_id = insert_file_row(conn, &item.entry, kind, &item.fingerprint, item.now)?;
    if is_note {
        let t = start();
        let mut stmt = conn
            .prepare_cached(index_sql::FTS_INSERT_SQL)
            .map_err(|e| AppError::db_with("准备写入全文索引", &e))?;
        stmt.execute(params![file_id, item.indexed_text])
            .map_err(|e| AppError::db_with("写入全文索引", &e))?;
        stop(t, Phase::Fts);
    }
    let Some(note) = item.note.as_ref() else {
        return Ok(FileOutcome::Indexed);
    };
    let t = start();
    insert_note_derived(conn, file_id, note, tags)?;
    stop(t, Phase::Derived);
    Ok(FileOutcome::Indexed)
}

pub(crate) fn write_force_chunk(
    conn: &Connection,
    items: &[PreparedItem],
) -> Result<(usize, Vec<String>), AppError> {
    let mut indexed = 0usize;
    let mut timed_out: Vec<String> = Vec::new();
    let mut tags = TagBatch::default();
    for item in items {
        match write_one(conn, item, &mut tags)? {
            FileOutcome::Indexed => indexed += 1,
            FileOutcome::TimedOut => {
                timed_out.push(format!("skip-timeout:{}", item.entry.rel_path));
            }
            FileOutcome::Skipped => {}
        }
    }
    tags.flush(conn)?;
    Ok((indexed, timed_out))
}

/// SkipUnchanged 的串行路径：先读后判跳过（未变文件不解析），沿用单文件实现。
pub(crate) fn write_sequential_chunk(
    conn: &Connection,
    root: &Path,
    chunk: &[ScanEntry],
    mode: IndexMode,
    parse_timeout: Duration,
) -> Result<(usize, Vec<String>), AppError> {
    let mut indexed = 0usize;
    let mut timed_out: Vec<String> = Vec::new();
    let mut tags = TagBatch::default();
    for entry in chunk {
        match index_file_mode_collect(conn, root, entry, mode, parse_timeout, &mut tags)? {
            FileOutcome::Indexed => indexed += 1,
            FileOutcome::TimedOut => {
                timed_out.push(format!("skip-timeout:{}", entry.rel_path));
            }
            FileOutcome::Skipped => {}
        }
    }
    tags.flush(conn)?;
    Ok((indexed, timed_out))
}
