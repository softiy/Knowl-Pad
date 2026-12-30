//! 链接查询层（M4 / FR-LINK-10~22）：**只读 SQL**，供命令层组装 IPC 形状。
//! 分工：本层只查索引库（`link`/`file`/`heading` 表）；**上下文片段**（FR-LINK-11）由命令层

use kp_domain::error::AppError;

use super::pool::DbPool;

// 行结构拆到 link_query_types，这里 re-export 以保持调用方与测试不变。
use super::link_query_notes::note_id;
pub use super::link_query_notes::{backlinks_for, files_referencing, link_by_id, outgoing_for};
#[allow(unused_imports)] // 供后续命令/测试按类型名取用（当前命令层只用值）
pub use super::link_query_types::{
    AmbiguousRow, BacklinkRow, DanglingGroup, HeadingRow, OutgoingRow,
};

pub fn dangling_groups(pool: &DbPool) -> Result<Vec<DanglingGroup>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT l.target_ref, f.rel_path FROM link l JOIN file f ON f.id = l.src_file_id \
                 WHERE l.status = 'dangling' ORDER BY l.target_ref, f.rel_path",
            )
            .map_err(|e| AppError::db_with("准备悬空查询失败", &e))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| AppError::db_with("执行悬空查询失败", &e))?;
        let mut groups: Vec<DanglingGroup> = Vec::new();
        let mut sources: Vec<String> = Vec::new();
        for row in rows {
            let (target_ref, src) = row.map_err(|e| AppError::db_with("读取悬空结果失败", &e))?;
            match groups.last_mut() {
                Some(g) if g.target_ref == target_ref => {
                    g.ref_count += 1;
                    if !sources.contains(&src) {
                        sources.push(src.clone());
                        g.source_count += 1;
                        if g.sample_sources.len() < 3 {
                            g.sample_sources.push(src);
                        }
                    }
                }
                _ => {
                    groups.push(DanglingGroup {
                        target_ref,
                        ref_count: 1,
                        source_count: 1,
                        sample_sources: vec![src.clone()],
                    });
                    sources = vec![src];
                }
            }
        }
        Ok(groups)
    })
}

pub fn ambiguous_rows(pool: &DbPool) -> Result<Vec<AmbiguousRow>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                // 一并取回各条的 link.id：面板要逐条"指定目标"，而 link_resolve_ambiguous 收的是 link_id。
                // 同时取 DEBT-26 的候选 JSON（多行 '|' 分隔）；空数组时回退旧查询以兼容测试夹具。
                "SELECT target_ref, COUNT(*), group_concat(id), group_concat(ambiguous_candidates, '|') FROM link \
                 WHERE status = 'ambiguous' GROUP BY target_ref ORDER BY target_ref",
            )
            .map_err(|e| AppError::db_with("准备歧义查询失败", &e))?;
        let groups: Vec<(String, i64, Option<String>, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| AppError::db_with("执行歧义查询失败", &e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取歧义结果失败", &e))?;
        let mut out = Vec::new();
        for (target_ref, ref_count, ids, stored_json) in groups {
            // 候选 = 与 target_ref 的最后一段（去 .md）大小写不敏感同名的笔记（FR-LINK-02 ②）
            let stem = target_ref
                .rsplit('/')
                .next()
                .unwrap_or(&target_ref)
                .trim_end_matches(".md");
            let mut cstmt = conn
                .prepare(
                    "SELECT rel_path FROM file WHERE kind = 'note' AND lower(stem) = lower(?1) \
                     ORDER BY rel_path",
                )
                .map_err(|e| AppError::db_with("准备候选查询失败", &e))?;
            let mut candidates: Vec<String> = cstmt
                .query_map(rusqlite::params![stem], |r| r.get::<_, String>(0))
                .map_err(|e| AppError::db_with("执行候选查询失败", &e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| AppError::db_with("读取候选结果失败", &e))?;
            drop(cstmt);
            // DEBT-26：优先用索引期落库的候选 file.id；候选为空（旧夹具）才走上面的旧查询回退。
            let mut stored_ids: Vec<i64> = stored_json.as_deref().unwrap_or_default()
                .split('|').filter_map(|s| serde_json::from_str::<Vec<i64>>(s).ok()).flatten().collect();
            stored_ids.sort_unstable(); stored_ids.dedup();
            if !stored_ids.is_empty() {
                let mut pstmt = conn.prepare("SELECT rel_path FROM file WHERE id = ?1")
                    .map_err(|e| AppError::db_with("准备歧义候选路径查询", &e))?;
                candidates = stored_ids.iter().filter_map(|id| pstmt.query_row([id], |r| r.get::<_, String>(0)).ok()).collect();
                candidates.sort();
            }
            // group_concat 返回逗号分隔；解析失败（理论上不会）时给空列表而不是 panic
            let link_ids: Vec<i64> = ids
                .unwrap_or_default()
                .split(',')
                .filter_map(|s| s.trim().parse::<i64>().ok())
                .collect();
            out.push(AmbiguousRow {
                target_ref,
                candidates,
                ref_count: ref_count as u32,
                link_ids,
            });
        }
        Ok(out)
    })
}

/// 孤立笔记：**没有任何出链且没有任何入链**（FR-LINK-21）；自链接两侧都不计（FR-LINK-07）。
///
/// 出链口径：`resolved` / `dangling` / `ambiguous` 都算"有出链"（FR-LINK-21 的"没有任何出链"）；
/// 只有悬空或歧义出链的笔记不是孤立笔记。入链仍只认 `resolved`（悬空/歧义没有确定目标）。
pub fn orphan_notes(pool: &DbPool) -> Result<Vec<String>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT f.rel_path FROM file f WHERE f.kind = 'note' \
                 AND NOT EXISTS (SELECT 1 FROM link l WHERE l.src_file_id = f.id \
                                 AND l.status IN ('resolved', 'dangling', 'ambiguous') \
                                 AND (l.dst_file_id IS NULL OR l.dst_file_id <> f.id)) \
                 AND NOT EXISTS (SELECT 1 FROM link l WHERE l.dst_file_id = f.id \
                                 AND l.status = 'resolved' AND l.src_file_id <> f.id) \
                 ORDER BY f.rel_path",
            )
            .map_err(|e| AppError::db_with("准备孤立查询失败", &e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| AppError::db_with("执行孤立查询失败", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取孤立结果失败", &e))
    })
}

pub fn headings_of(pool: &DbPool, rel_path: &str) -> Result<Vec<HeadingRow>, AppError> {
    pool.with_reader(|conn| {
        let Some(id) = note_id(conn, rel_path)? else {
            return Ok(Vec::new());
        };
        let mut stmt = conn
            .prepare(
                "SELECT level, text, anchor, line FROM heading WHERE file_id = ?1 ORDER BY sort_order",
            )
            .map_err(|e| AppError::db_with("准备标题查询失败", &e))?;
        let rows = stmt
            .query_map(rusqlite::params![id], |r| {
                Ok(HeadingRow {
                    level: r.get::<_, i64>(0)? as u32,
                    text: r.get(1)?,
                    anchor: r.get(2)?,
                    line: r.get::<_, i64>(3)? as u32,
                })
            })
            .map_err(|e| AppError::db_with("执行标题查询失败", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取标题结果失败", &e))
    })
}

#[cfg(test)]
#[path = "link_query_tests.rs"]
mod tests;
