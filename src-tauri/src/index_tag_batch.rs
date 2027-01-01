//! 全量索引的 **chunk 批量标签写**（NFR-PERF-03 第 1 步）。
//!
//! 旧路径对**每次标签出现**做 3 次 SQL（upsert → select id → insert file_tag）。标准 3000 篇
//! 夹具实测有 24.9 万次标签出现，单这一项就是 tag 阶段的主要成本。
//!
//! 本模块在 `BATCH_SIZE` 个文件的 chunk 内先收集，再在**同一个事务**里：
//! 1. 一次 `SELECT id, norm, depth, is_leaf … WHERE norm IN (… ≤999 个占位符)` 拿已有行；
//! 2. 对未见过的 norm 做多行 upsert（display 取 chunk 内首次、depth 取最后一次、is_leaf 按 AND 合并 0 胜）；
//! 3. 只对**新增** norm 补查一次 id；
//! 4. 用 prepared `FILE_TAG_INSERT_SQL` 循环写 `file_tag`。
//!
//! 唯一性 / display 首次胜 / depth 最后胜 / **is_leaf 0 胜（AND）**都由上述顺序保证；原子性由调用方的
//! `BEGIN IMMEDIATE … COMMIT` 保证（本模块不自己开事务）。
//!
//! **is_leaf 只降不升（DEBT-59 / B2）**：只要任一出现或任一子孙表明某 norm 是祖先，写入就必须保持
//! `is_leaf = 0`（同 chunk 内按 AND 合并，跨 chunk 与已存在行走 SQL 的 `MIN`）。写路径**不会**把 0 恢复为 1；
//! 子标签被删除/改写后父标签恢复叶子，由收尾的 `index_resolve::recount_tag_is_leaf` 在孤儿标签清理之后重算。
//!
//! 拆成独立文件是为了 CODE-11：`index_write.rs` 只保留按文件即时写的派生表。

use std::collections::HashMap;

use rusqlite::{params, params_from_iter, Connection};

use kp_domain::error::AppError;
use kp_domain::md_parse;

use crate::index_sql;
use crate::index_tag_lookup::{select_tag_rows, ExistingTag};

/// 一条多行 upsert 一次最多写多少行：每行 4 个参数，240 × 4 = 960 ≤ 999。
const TAG_UPSERT_ROWS: usize = 240;

/// 一个 chunk 内待写的标签。
///
/// 只在本批事务内累积，**不跨 chunk**：这样 display 的"首次出现"仍然按全局文件顺序判定，
/// 而 is_leaf 的"0 胜"（AND）也能在同一批内算准；跨 chunk 的 0 由 SQL 的 `MIN` 保持，不会翻回 1。
#[derive(Default)]
pub(crate) struct TagBatch {
    /// 按 norm **首次出现**的顺序排列；多行 upsert 的顺序由此确定，tag.id 的分配顺序不变。
    tags: Vec<PendingTag>,
    /// norm → tags 下标。
    by_norm: HashMap<String, usize>,
    /// 每次标签出现对应一行 file_tag（含层级展开出的祖先）。
    file_tags: Vec<PendingFileTag>,
}

struct PendingTag {
    norm: String,
    /// chunk 内该 norm **首次**出现的原文大小写（display 首次胜）。
    display: String,
    /// 最后一次出现决定的层级（depth 由 norm 的段数唯一决定，同 norm 恒等）。
    depth: i64,
    /// chunk 内所有出现按 AND 合并后的"是否最末级"：任一出现/子孙表明是祖先就为 false（0 胜）。
    is_leaf: bool,
}

pub(crate) struct PendingFileTag {
    pub(crate) file_id: i64,
    pub(crate) tag: usize,
    pub(crate) line: i64,
    pub(crate) col: i64,
    pub(crate) source: &'static str,
    pub(crate) explicit: bool,
}

impl TagBatch {
    /// 只收集，不写库：这是"每 chunk 批量写标签"的前提。
    pub(crate) fn collect(&mut self, file_id: i64, note: &md_parse::ParsedNote) {
        for t in &note.tags {
            let depth = t.name.split('/').count() as i64;
            let index = match self.by_norm.get(&t.norm) {
                Some(&index) => index,
                None => {
                    let index = self.tags.len();
                    self.tags.push(PendingTag {
                        norm: t.norm.clone(),
                        display: t.name.clone(),
                        depth,
                        is_leaf: t.is_leaf,
                    });
                    self.by_norm.insert(t.norm.clone(), index);
                    index
                }
            };
            // depth 最后一次胜（同一 norm 恒等）；is_leaf 按 AND 合并 —— 同一 chunk 里先以祖先形态出现后，
            // 再直接写父标签（true）也不能翻回 true（DEBT-59 / B2）。display 首次创建时已固定，不再覆盖。
            let pending = &mut self.tags[index];
            pending.depth = depth;
            pending.is_leaf = pending.is_leaf && t.is_leaf;
            self.file_tags.push(PendingFileTag {
                file_id,
                tag: index,
                line: t.line,
                col: t.col as i64,
                source: t.source.as_str(),
                explicit: t.explicit,
            });
        }
    }

    /// 在当前 chunk 事务内落库：批量查 id → 批量 upsert 新 norm → 批量插 file_tag。
    ///
    /// 原子性不变：调用方在 BEGIN IMMEDIATE 之后、COMMIT 之前调用；任何一步失败都由
    /// 外层事务回滚，不会留下"标签写了、file_tag 没写"的半成品。
    pub(crate) fn flush(&mut self, conn: &Connection) -> Result<(), AppError> {
        use crate::index_profile::{start, stop, Phase};
        if self.file_tags.is_empty() {
            return Ok(());
        }
        let t_all = start();
        let t_select = start();
        let existing = self.select_existing(conn)?;
        stop(t_select, Phase::TagSelect);
        let unseen = self.unseen(&existing);

        let t_upsert = start();
        Self::upsert_unseen(conn, &unseen)?;
        stop(t_upsert, Phase::TagUpsert);

        let t_select = start();
        let unseen_norms: Vec<&str> = unseen.iter().map(|t| t.norm.as_str()).collect();
        let new_rows = select_tag_rows(conn, &unseen_norms)?;
        stop(t_select, Phase::TagSelect);
        let ids = self.ids(&existing, &new_rows)?;

        self.update_seen_structure(conn, &existing)?;
        crate::index_write::insert_file_tags(conn, &self.file_tags, &ids)?;
        self.clear();
        stop(t_all, Phase::Tag);
        Ok(())
    }

    /// 一次 SELECT id, norm, depth, is_leaf … WHERE norm IN (…)，最多 999 个占位符。
    fn select_existing(&self, conn: &Connection) -> Result<HashMap<String, ExistingTag>, AppError> {
        let norms: Vec<&str> = self.tags.iter().map(|t| t.norm.as_str()).collect();
        select_tag_rows(conn, &norms)
    }

    /// 只取本批尚未在 tag 表中的 norm（保持首次出现顺序）。
    fn unseen<'a>(&'a self, existing: &HashMap<String, ExistingTag>) -> Vec<&'a PendingTag> {
        self.tags
            .iter()
            .filter(|t| !existing.contains_key(&t.norm))
            .collect()
    }

    /// 多行 upsert 未见过的 norm；display 取 chunk 内首次出现值，depth 取最后一次。
    /// `is_leaf` 与 `TAG_UPSERT_SQL` 同语义：`MIN(tag.is_leaf, excluded.is_leaf)`（0 胜 / AND）——
    /// 即使出现并发或重复冲突，也不会把已有的 0 改回 1。
    ///
    /// **不用 RETURNING 取回新 id**：2026-10-15 在 3000 篇上做过两轮对照，
    /// 单条 "INSERT … ON CONFLICT … RETURNING id" 让 tag 阶段 4541/4647 → 5787/5792 ms（+25%）。
    /// 现在 upsert 之后只对**新增** norm 补查一次 id，查询次数与批大小无关。
    fn upsert_unseen(conn: &Connection, unseen: &[&PendingTag]) -> Result<(), AppError> {
        for chunk in unseen.chunks(TAG_UPSERT_ROWS) {
            let mut sql =
                String::from("INSERT INTO tag (norm, display, depth, is_leaf, ref_count) VALUES ");
            let mut values: Vec<rusqlite::types::Value> = Vec::with_capacity(chunk.len() * 4);
            for (i, t) in chunk.iter().enumerate() {
                if i > 0 {
                    sql.push(',');
                }
                sql.push_str("(?, ?, ?, ?, 0)");
                values.push(t.norm.clone().into());
                values.push(t.display.clone().into());
                values.push(t.depth.into());
                values.push(if t.is_leaf { 1i64 } else { 0i64 }.into());
            }
            sql.push_str(
                " ON CONFLICT(norm) DO UPDATE SET depth = excluded.depth, \
                 is_leaf = MIN(tag.is_leaf, excluded.is_leaf)",
            );
            conn.execute(&sql, params_from_iter(values))
                .map_err(|e| AppError::db_with("批量写入标签", &e))?;
        }
        Ok(())
    }

    /// 已存在的 tag：只更新发生变化的结构字段（display 保持库里首次值）；
    /// `is_leaf` 只按 AND 收紧（`old && pending`），**绝不把已有 0 改成 1** —— 叶子恢复由收尾的
    /// `index_resolve::recount_tag_is_leaf` 按 tag 表层级重算，不在写路径上。
    fn update_seen_structure(
        &self,
        conn: &Connection,
        existing: &HashMap<String, ExistingTag>,
    ) -> Result<(), AppError> {
        use crate::index_profile::{start, stop, Phase};
        let t = start();
        for tag in &self.tags {
            let Some(old) = existing.get(&tag.norm) else {
                continue;
            };
            let leaf = if old.is_leaf != 0 && tag.is_leaf {
                1i64
            } else {
                0i64
            };
            if old.depth == tag.depth && old.is_leaf == leaf {
                continue;
            }
            // 复用 TAG_UPSERT_SQL：行已存在，ON CONFLICT 只更新结构字段（display 不覆盖），
            // 且 `is_leaf = MIN(tag.is_leaf, excluded.is_leaf)` 再兜一道 AND 语义（已有 0 不会被翻成 1）。
            let mut stmt = conn
                .prepare_cached(index_sql::TAG_UPSERT_SQL)
                .map_err(|e| AppError::db_with("准备更新标签结构", &e))?;
            stmt.execute(params![tag.norm, tag.display, tag.depth, leaf])
                .map_err(|e| AppError::db_with("更新标签结构", &e))?;
        }
        stop(t, Phase::TagUpsert);
        Ok(())
    }

    /// 标签下标 → tag.id（已有行来自第一次 SELECT，新插入行来自 upsert 后的补查）。
    fn ids(
        &self,
        existing: &HashMap<String, ExistingTag>,
        new_rows: &HashMap<String, ExistingTag>,
    ) -> Result<Vec<i64>, AppError> {
        self.tags
            .iter()
            .map(|t| {
                existing
                    .get(&t.norm)
                    .or_else(|| new_rows.get(&t.norm))
                    .map(|r| r.id)
                    .ok_or_else(|| AppError::db("批量写入标签后缺少 id"))
            })
            .collect()
    }

    fn clear(&mut self) {
        self.tags.clear();
        self.by_norm.clear();
        self.file_tags.clear();
    }
}
