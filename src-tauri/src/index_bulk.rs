//! 全量索引编排（从 `index_engine.rs` 拆出：CODE-11 硬上限 + 批量/WAL/并行策略的落脚点）。
//!
//! 与单文件路径的关系：`index_engine::index_file_mode_collect` 仍是**增量/跳过模式**的单文件实现；
//! 本模块在 Force 全量索引时把「读盘 + 指纹 + 解析 + 分词」并行化（`PERF-04` 要求文件解析并行、DB 写入串行），
//! 再在唯一写线程上按原顺序批量写入（行序、标签显示首次胜、警告顺序都与串行路径一致）。
//!
//! WAL 策略（2026-12-16）：全量索引期间临时把 `wal_autocheckpoint` 置 0，结束时一次 `wal_checkpoint(TRUNCATE)`。
//! 否则每个 chunk（200 文件）的 COMMIT 都可能触发 checkpoint；2026-12-15 同档证据显示 Windows runner 上
//! 大库首次索引的 `txn_commit` 达 92s（重建 247s），是整次索引最大的单项。

use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::Connection;

use kp_domain::error::AppError;

use crate::index_engine::{IndexMode, IndexOutcome, BATCH_SIZE, PARSE_TIMEOUT};
use crate::index_profile::{start, stop, Phase};
use crate::index_resolve;
use crate::index_scan::{scan_vault, ScanEntry};
use crate::index_sql;
use crate::storage::index::{clear_meta, read_meta, set_meta, META_REBUILD_IN_PROGRESS};
use crate::storage::pool::DbPool;
use crate::storage::pragma;

use crate::index_bulk_prepare::{
    parse_workers, prepare_chunk, write_force_chunk, write_sequential_chunk,
};

/// 在 writer 线程上执行一个 chunk 事务（BEGIN → 写入 → 标签 flush → COMMIT），并计时。
fn commit_chunk<T, F>(conn: &mut Connection, body: F) -> Result<T, AppError>
where
    F: FnOnce(&Connection) -> Result<T, AppError>,
{
    let t = start();
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| AppError::db_with("开启索引事务", &e))?;
    stop(t, Phase::TxnBegin);
    let out = body(conn)?;
    let t = start();
    conn.execute_batch("COMMIT")
        .map_err(|e| AppError::db_with("提交索引事务", &e))?;
    stop(t, Phase::TxnCommit);
    Ok(out)
}

fn run_full_index<F: FnMut(usize, usize), C: Fn() -> bool>(
    pool: &DbPool,
    root: &Path,
    mut progress: F,
    mode: IndexMode,
    should_cancel: C,
    parse_timeout: Duration,
) -> Result<IndexOutcome, AppError> {
    // AC-REL-02 / DEBT-45：开始前打标记（取消不清，与崩溃共用同一标记）。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
        .to_string();
    pool.with_writer(move |conn| set_meta(conn, META_REBUILD_IN_PROGRESS, &stamp))?;
    let (entries, warnings) = scan_vault(root)?;
    let total = entries.len();
    let mut outcome = IndexOutcome {
        warnings,
        ..Default::default()
    };
    let mut done = 0usize;
    let workers = if mode == IndexMode::Force && total >= BATCH_SIZE * 2 {
        parse_workers()
    } else {
        1
    };
    for chunk in entries.chunks(BATCH_SIZE) {
        if should_cancel() {
            outcome.cancelled = true;
            return Ok(outcome);
        }
        let chunk_len = chunk.len();
        let (indexed, timed_out) = if mode == IndexMode::Force {
            let chunk_vec: Vec<ScanEntry> = chunk.to_vec();
            let items = prepare_chunk(root, &chunk_vec, parse_timeout, workers)?;
            pool.with_writer(move |conn| {
                commit_chunk(conn, |conn| write_force_chunk(conn, &items))
            })?
        } else {
            let chunk_owned: Vec<ScanEntry> = chunk.to_vec();
            let root_owned = root.to_path_buf();
            pool.with_writer(move |conn| {
                commit_chunk(conn, |conn| {
                    write_sequential_chunk(conn, &root_owned, &chunk_owned, mode, parse_timeout)
                })
            })?
        };
        outcome.indexed += indexed;
        outcome.warnings.extend(timed_out);
        done += chunk_len;
        progress(done, total);
    }
    // 收尾裁决（同事务；此时候选行已齐）。
    pool.with_writer(|conn| {
        let t_all = start();
        let t = start();
        conn.execute_batch("BEGIN IMMEDIATE")
            .map_err(|e| AppError::db_with("开启裁决事务", &e))?;
        stop(t, Phase::TxnBegin);
        let t = start();
        index_resolve::resolve_links(conn)?;
        stop(t, Phase::ResolveLinks);
        let t = start();
        index_resolve::recount_tags(conn)?;
        stop(t, Phase::RecountTags);
        let t = start();
        conn.execute_batch("COMMIT")
            .map_err(|e| AppError::db_with("提交裁决事务", &e))?;
        stop(t, Phase::TxnCommit);
        stop(t_all, Phase::Resolve);
        Ok(())
    })?;
    // 清孤儿标签（只在未取消的收尾做；见 index_sql::ORPHAN_TAGS_DELETE_SQL 的说明）。
    pool.with_writer(|conn| {
        conn.execute(index_sql::ORPHAN_TAGS_DELETE_SQL, [])
            .map(|_| ())
            .map_err(|e| AppError::db_with("清理孤儿标签", &e))
    })?;
    // AC-REL-02：全部完成后才清标记；NFR-PERF-05：自增候选缓存代次。
    pool.with_writer(|conn| {
        let previous: u64 = read_meta(conn, "quick_open_generation")?
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        clear_meta(conn, META_REBUILD_IN_PROGRESS)?;
        set_meta(conn, "quick_open_generation", &(previous + 1).to_string())
    })?;
    // 批量期间自动 checkpoint 已关闭：这里显式落盘一次（计入 TxnCommit；失败只记日志，WAL 仍安全）。
    let t = start();
    let checkpoint = pool.with_writer(|conn| pragma::checkpoint_truncate(conn));
    stop(t, Phase::TxnCommit);
    match checkpoint {
        Ok((0, _, _)) => {}
        Ok((busy, log, done_pages)) => tracing::warn!(
            busy,
            log,
            done_pages,
            "索引收尾 checkpoint 未完全完成，WAL 留待后续检查点"
        ),
        Err(err) => tracing::warn!(error = %err, "索引收尾 checkpoint 失败，WAL 留待后续检查点"),
    }
    Ok(outcome)
}

/// 全量索引（默认 Force；不检查取消）。生产走 `full_index_cancellable`，这里是测试用包装。
#[allow(dead_code)]
pub fn full_index<F: FnMut(usize, usize)>(
    pool: &DbPool,
    root: &Path,
    progress: F,
) -> Result<IndexOutcome, AppError> {
    full_index_cancellable(pool, root, progress, IndexMode::Force, || false)
}

/// 全量索引：分批事务写库、按批回调进度、批间检查取消（AC-VAULT-05）。
pub fn full_index_cancellable<F: FnMut(usize, usize), C: Fn() -> bool>(
    pool: &DbPool,
    root: &Path,
    progress: F,
    mode: IndexMode,
    should_cancel: C,
) -> Result<IndexOutcome, AppError> {
    full_index_with_timeout(pool, root, progress, mode, should_cancel, PARSE_TIMEOUT)
}

/// 同上，但单文件解析超时**可注入**（SEC-03 的默认值是 [`PARSE_TIMEOUT`]）。
///
/// 批量 WAL 策略：入口关闭自动 checkpoint，出口（无论成功/取消/错误）恢复；成功时在收尾显式
/// `wal_checkpoint(TRUNCATE)` 一次并计入 `duration_ms`。
pub fn full_index_with_timeout<F: FnMut(usize, usize), C: Fn() -> bool>(
    pool: &DbPool,
    root: &Path,
    progress: F,
    mode: IndexMode,
    should_cancel: C,
    parse_timeout: Duration,
) -> Result<IndexOutcome, AppError> {
    let started = Instant::now();
    pool.with_writer(|conn| pragma::set_wal_autocheckpoint(conn, 0))
        .map_err(|err| AppError::db_with("关闭索引自动 checkpoint", &err))?;
    let mut result = run_full_index(pool, root, progress, mode, should_cancel, parse_timeout);
    let restore = pool
        .with_writer(|conn| pragma::set_wal_autocheckpoint(conn, pragma::WAL_AUTOCHECKPOINT_PAGES));
    if let Err(err) = restore {
        tracing::warn!(error = %err, "恢复索引自动 checkpoint 设置失败");
        if result.is_ok() {
            result = Err(err);
        }
    }
    if let Ok(outcome) = result.as_mut() {
        outcome.duration_ms = started.elapsed().as_millis() as u64;
    }
    result
}
