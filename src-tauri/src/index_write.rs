//! 索引的**写入侧**：把 [`kp_domain::md_parse::ParsedNote`] 落进派生表（标题 / 块 ID / 链接 / 标签 / 别名）。
//!
//! 从 `index_engine.rs` 拆出，理由与 `index_scan.rs` 同源：CODE-11 的文件级硬上限是 350 SLOC。
//! 边界取"事务内、依赖 file_id 的派生写入"这一整体 —— 拆在别处会把事务语义切碎
//! （这些函数**必须**由调用方在同一个事务里调用：先删旧行、再写新行）。
//!
//! 标签的 chunk 批量写已拆到 `index_tag_batch.rs`（CODE-11 的 200 行预警线）；
//! 本文件只保留按文件即时写的派生表，以及标签收集的调用点。

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};

use kp_domain::error::AppError;
use kp_domain::md_parse;

use crate::index_sql;
use crate::index_tag_batch::{PendingFileTag, TagBatch};

/// 把单文件解析结果写入派生表（标题 / 块 ID / 链接 / 标签 / 别名）。
///
/// 标签只**收集**到 `tags`，由调用方在本 chunk 结束时统一 `flush` —— 见 [`TagBatch::flush`]。
/// 其余派生表仍按文件即时写入；所有写入都在调用方开启的同一个事务里。
pub(crate) fn insert_note_derived(
    conn: &Connection,
    file_id: i64,
    note: &md_parse::ParsedNote,
    tags: &mut TagBatch,
) -> Result<(), AppError> {
    use crate::index_profile::{start, stop, Phase};
    let t = start();
    for (i, h) in note.headings.iter().enumerate() {
        let mut stmt = conn
            .prepare_cached(index_sql::HEADING_INSERT_SQL)
            .map_err(|e| AppError::db_with("准备写入标题", &e))?;
        stmt.execute(params![
            file_id,
            h.level as i64,
            h.text,
            h.text,
            h.line as i64,
            i as i64
        ])
        .map_err(|e| AppError::db_with("写入标题", &e))?;
    }
    stop(t, Phase::Heading);
    let t = start();
    for b in &note.block_ids {
        let mut stmt = conn
            .prepare_cached(index_sql::BLOCK_ID_INSERT_SQL)
            .map_err(|e| AppError::db_with("准备写入块 ID", &e))?;
        stmt.execute(params![
            file_id,
            b.id,
            b.start_line as i64,
            b.end_line as i64
        ])
        .map_err(|e| AppError::db_with("写入块 ID", &e))?;
    }
    stop(t, Phase::BlockId);
    insert_links(conn, file_id, note)?;
    let t = start();
    tags.collect(file_id, note);
    stop(t, Phase::Tag);
    let t = start();
    if let Some(fm) = note.frontmatter.as_ref() {
        for alias in &fm.aliases {
            let mut stmt = conn
                .prepare_cached(index_sql::ALIAS_INSERT_SQL)
                .map_err(|e| AppError::db_with("准备写入别名", &e))?;
            stmt.execute(params![file_id, alias])
                .map_err(|e| AppError::db_with("写入别名", &e))?;
        }
    }
    stop(t, Phase::Alias);
    Ok(())
}

/// 一条多行 INSERT 最多写多少条链接：7 个参数/行 × 120 = 840 ≤ 999。
const LINK_BATCH_ROWS: usize = 120;

/// link 表：每条链接一行。多行 INSERT 批量写入（单个文件通常有几十条链接；大库 ~120 万条）。
///
/// 说明：旧实现逐条 `prepare_cached` + `execute`；在 20000 篇 / 4KB 的大库上 `link` 阶段实测 14s（本地）
/// / 12s（Windows runner）。多行 INSERT 把百万级 SQL 往返降到万级（每个文件 1–2 条语句）。
fn insert_links(
    conn: &Connection,
    file_id: i64,
    note: &md_parse::ParsedNote,
) -> Result<(), AppError> {
    use crate::index_profile::{start, stop, Phase};
    let t = start();
    for batch in note.links.chunks(LINK_BATCH_ROWS) {
        if batch.len() == 1 {
            let l = &batch[0];
            let mut stmt = conn
                .prepare_cached(index_sql::LINK_INSERT_SQL)
                .map_err(|e| AppError::db_with("准备写入链接", &e))?;
            stmt.execute(params![
                file_id,
                l.target,
                l.anchor,
                l.alias,
                link_kind_str(l.kind),
                l.line as i64,
                l.col as i64
            ])
            .map_err(|e| AppError::db_with("写入链接", &e))?;
            continue;
        }
        let mut sql = String::from(
            "INSERT INTO link (src_file_id, dst_file_id, target_ref, anchor, alias, link_kind, status, line, col) VALUES ",
        );
        let mut values: Vec<Value> = Vec::with_capacity(batch.len() * 7);
        for (i, l) in batch.iter().enumerate() {
            if i > 0 {
                sql.push(',');
            }
            sql.push_str("(?, NULL, ?, ?, ?, ?, 'dangling', ?, ?)");
            values.push(Value::Integer(file_id));
            values.push(Value::Text(l.target.clone()));
            values.push(l.anchor.clone().map(Value::Text).unwrap_or(Value::Null));
            values.push(l.alias.clone().map(Value::Text).unwrap_or(Value::Null));
            values.push(Value::Text(link_kind_str(l.kind).to_string()));
            values.push(Value::Integer(i64::from(l.line)));
            values.push(Value::Integer(i64::from(l.col)));
        }
        conn.execute(&sql, params_from_iter(values))
            .map_err(|e| AppError::db_with("批量写入链接", &e))?;
    }
    stop(t, Phase::Link);
    Ok(())
}

fn link_kind_str(kind: md_parse::LinkKind) -> &'static str {
    match kind {
        md_parse::LinkKind::Embed => "embed",
        md_parse::LinkKind::Link => "link",
    }
}

/// 一条多行 INSERT 最多写多少条 file_tag：6 个参数/行 × 150 = 900 ≤ 999。
const FILE_TAG_BATCH_ROWS: usize = 150;

/// 批量写 `file_tag`（全量索引的 chunk 收尾调用）。
///
/// 旧实现对每次标签出现 `execute` 一次；大库（20000 篇 / 4KB）实测 ~120 万行 ⇒ 12s（本地）。
/// 现在按 150 行/语句批量写入，把 SQL 往返降到千级；单行仍走缓存的 `FILE_TAG_INSERT_SQL`。
pub(crate) fn insert_file_tags(
    conn: &Connection,
    file_tags: &[PendingFileTag],
    ids: &[i64],
) -> Result<(), AppError> {
    use crate::index_profile::{start, stop, Phase};
    let t = start();
    for batch in file_tags.chunks(FILE_TAG_BATCH_ROWS) {
        if batch.len() == 1 {
            let ft = &batch[0];
            let mut stmt = conn
                .prepare_cached(index_sql::FILE_TAG_INSERT_SQL)
                .map_err(|e| AppError::db_with("准备文件标签关联", &e))?;
            stmt.execute(params![
                ft.file_id,
                ids[ft.tag],
                ft.line,
                ft.col,
                ft.source,
                if ft.explicit { 1 } else { 0 }
            ])
            .map_err(|e| AppError::db_with("写入文件标签关联", &e))?;
            continue;
        }
        let mut sql = String::from(
            "INSERT INTO file_tag (file_id, tag_id, line, col, source, explicit) VALUES ",
        );
        let mut values: Vec<Value> = Vec::with_capacity(batch.len() * 6);
        for (i, ft) in batch.iter().enumerate() {
            if i > 0 {
                sql.push(',');
            }
            sql.push_str("(?, ?, ?, ?, ?, ?)");
            values.push(Value::Integer(ft.file_id));
            values.push(Value::Integer(ids[ft.tag]));
            values.push(Value::Integer(ft.line));
            values.push(Value::Integer(ft.col));
            values.push(Value::Text(ft.source.to_string()));
            values.push(Value::Integer(if ft.explicit { 1 } else { 0 }));
        }
        conn.execute(&sql, params_from_iter(values))
            .map_err(|e| AppError::db_with("批量写入文件标签关联", &e))?;
    }
    stop(t, Phase::TagFileTag);
    Ok(())
}
