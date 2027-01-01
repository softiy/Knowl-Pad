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
use std::time::Duration;

use rusqlite::Connection;

use kp_domain::error::AppError;

use crate::index_engine::{scan_vault, IndexMode, IndexOutcome, BATCH_SIZE};
use crate::index_profile::{start, stop, Phase};
use crate::index_resolve;
use crate::index_scan::ScanEntry;
use crate::index_sql;
use crate::storage::index::{clear_meta, read_meta, set_meta, META_REBUILD_IN_PROGRESS};
use crate::storage::pool::DbPool;
use crate::storage::pragma;

use crate::index_bulk_prepare::{
    parse_workers, prepare_chunk, spawn_prepare, write_force_chunk, write_sequential_chunk,
    PreparedItem,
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

pub(crate) fn run_full_index<F: FnMut(usize, usize), C: Fn() -> bool>(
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
    // 空库 + Force：临时移除 link / file_tag 的二级索引（见 index_sql::BULK_DROP_INDEXES_SQL）。
    // 仅当 file 表为空时移除：非空库的 delete_old 级联依赖这些索引；任何 Force 收尾都会重建。
    if mode == IndexMode::Force {
        pool.with_writer(|conn| {
            let files: i64 = conn
                .query_row("SELECT count(*) FROM file", [], |row| row.get(0))
                .map_err(|e| AppError::db_with("检查索引库是否为空", &e))?;
            if files == 0 {
                conn.execute_batch(index_sql::BULK_DROP_INDEXES_SQL)
                    .map_err(|e| AppError::db_with("延后批量索引二级索引", &e))?;
            }
            Ok(())
        })?;
    }
    // Force + 并行时做流水线：准备 chunk N+1 与写 chunk N 重叠（CPU/IO 与单写线程互相隐藏等待）。
    let chunks: Vec<&[ScanEntry]> = entries.chunks(BATCH_SIZE).collect();
    let pipelined = mode == IndexMode::Force && workers > 1;
    let mut pending: Option<std::thread::JoinHandle<Result<Vec<PreparedItem>, AppError>>> = None;
    if pipelined {
        if let Some(first) = chunks.first() {
            pending = Some(spawn_prepare(root, first, parse_timeout, workers));
        }
    }
    for (idx, chunk) in chunks.iter().enumerate() {
        if should_cancel() {
            if let Some(handle) = pending.take() {
                let _ = handle.join();
            }
            outcome.cancelled = true;
            return Ok(outcome);
        }
        let chunk_len = chunk.len();
        let (indexed, timed_out) = if mode == IndexMode::Force {
            let items = if pipelined {
                let handle = pending.take().expect("流水线 prepare 句柄缺失");
                handle
                    .join()
                    .unwrap_or_else(|_| Err(AppError::db("索引解析线程异常退出")))?
            } else {
                prepare_chunk(root, chunk, parse_timeout, workers)?
            };
            if pipelined && idx + 1 < chunks.len() {
                pending = Some(spawn_prepare(root, chunks[idx + 1], parse_timeout, workers));
            }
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
    finalize_full_index(pool, mode)?;
    Ok(outcome)
}

/// 全量索引收尾：裁决 → 孤儿标签清理 → 重算 is_leaf → 恢复二级索引 → 清重建标记 → 显式 checkpoint。
fn finalize_full_index(pool: &DbPool, mode: IndexMode) -> Result<(), AppError> {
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
    // 清孤儿标签 + 按 tag 表自身层级重算 is_leaf（只在未取消的收尾做；见 index_sql::ORPHAN_TAGS_DELETE_SQL 的说明）。
    // 顺序不可颠倒：先删掉已无引用的标签行（例如被删除/改写的子标签），父标签才能在重算时恢复为叶子（DEBT-59 / B2）。
    // 两条语句放在同一事务里：孤儿清理与叶子重算要么一起生效、要么都不生效。
    pool.with_writer(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| AppError::db_with("开启标签收尾事务", &e))?;
        tx.execute(index_sql::ORPHAN_TAGS_DELETE_SQL, [])
            .map_err(|e| AppError::db_with("清理孤儿标签", &e))?;
        index_resolve::recount_tag_is_leaf(&tx)?;
        tx.commit()
            .map_err(|e| AppError::db_with("提交标签收尾事务", &e))
    })?;
    // Force 收尾恢复被延后的二级索引（幂等）；放在清标记之前：建索引失败则下次打开仍判重建中。
    if mode == IndexMode::Force {
        let t = start();
        pool.with_writer(|conn| {
            conn.execute_batch(index_sql::BULK_CREATE_INDEXES_SQL)
                .map_err(|e| AppError::db_with("重建批量索引二级索引", &e))
        })?;
        stop(t, Phase::Derived);
    }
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
    Ok(())
}
