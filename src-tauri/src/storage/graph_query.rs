//! 图谱快照查询（M6）：只读索引库，取构建全局 / 局部图谱所需的原始行。
//!
//! 过滤、N 跳裁剪与度数计算在 `commands::graph` 的纯组装层完成；SQL 只读 `file` / `link` / `file_tag`。
//! 排序保证再上层构建结果确定：notes 按 id、links 按 id、tags 按 file_id + norm。

use super::pool::DbPool;
use kp_domain::error::AppError;
use rusqlite::Connection;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphNoteRow {
    pub id: i64,
    pub rel_path: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphLinkRow {
    pub id: i64,
    pub src_file_id: i64,
    pub dst_file_id: Option<i64>,
    pub target_ref: String,
    pub link_kind: String,
    pub status: String,
}

#[derive(Debug, Clone, Default)]
pub struct GraphSnapshot {
    pub notes: Vec<GraphNoteRow>,
    pub links: Vec<GraphLinkRow>,
    /// file_id → 规范化标签键（小写、不含 #），已去重并排序。
    pub tags: HashMap<i64, Vec<String>>,
}

pub fn snapshot(pool: &DbPool) -> Result<GraphSnapshot, AppError> {
    pool.with_reader(load_snapshot)
}

fn load_snapshot(conn: &Connection) -> Result<GraphSnapshot, AppError> {
    let notes = load_notes(conn)?;
    let links = load_links(conn)?;
    let tags = load_tags(conn)?;
    Ok(GraphSnapshot { notes, links, tags })
}

fn load_notes(conn: &Connection) -> Result<Vec<GraphNoteRow>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, rel_path, name FROM file WHERE deleted = 0 AND kind = 'note' ORDER BY id",
        )
        .map_err(|e| AppError::db_with("准备图谱笔记查询", &e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(GraphNoteRow {
                id: r.get(0)?,
                rel_path: r.get(1)?,
                name: r.get(2)?,
            })
        })
        .map_err(|e| AppError::db_with("执行图谱笔记查询", &e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::db_with("读取图谱笔记结果", &e))
}

fn load_links(conn: &Connection) -> Result<Vec<GraphLinkRow>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT l.id, l.src_file_id, l.dst_file_id, l.target_ref, l.link_kind, l.status \
             FROM link l JOIN file s ON s.id = l.src_file_id \
             WHERE s.deleted = 0 AND s.kind = 'note' ORDER BY l.id",
        )
        .map_err(|e| AppError::db_with("准备图谱链接查询", &e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(GraphLinkRow {
                id: r.get(0)?,
                src_file_id: r.get(1)?,
                dst_file_id: r.get(2)?,
                target_ref: r.get(3)?,
                link_kind: r.get(4)?,
                status: r.get(5)?,
            })
        })
        .map_err(|e| AppError::db_with("执行图谱链接查询", &e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::db_with("读取图谱链接结果", &e))
}

fn load_tags(conn: &Connection) -> Result<HashMap<i64, Vec<String>>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT ft.file_id, t.norm FROM file_tag ft JOIN tag t ON t.id = ft.tag_id \
             JOIN file f ON f.id = ft.file_id \
             WHERE f.deleted = 0 AND f.kind = 'note' ORDER BY ft.file_id, t.norm",
        )
        .map_err(|e| AppError::db_with("准备图谱标签查询", &e))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| AppError::db_with("执行图谱标签查询", &e))?;
    let mut out: HashMap<i64, Vec<String>> = HashMap::new();
    for row in rows {
        let (file_id, norm) = row.map_err(|e| AppError::db_with("读取图谱标签结果", &e))?;
        let list = out.entry(file_id).or_default();
        if list.last() != Some(&norm) {
            list.push(norm);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_is_stable_and_skips_non_note_sources() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        std::fs::write(root.join("a.md"), "[[b]] #x").expect("写笔记");
        std::fs::write(root.join("b.md"), "内容").expect("写笔记");
        std::fs::write(root.join("pic.png"), b"PNG").expect("写附件");
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        let s = snapshot(&pool).expect("快照");
        assert_eq!(
            s.notes
                .iter()
                .map(|n| n.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["a.md", "b.md"]
        );
        assert!(!s.links.is_empty());
        assert!(s.links.iter().all(|l| l.src_file_id == s.notes[0].id));
        assert_eq!(
            s.tags.get(&s.notes[0].id).expect("a 有标签"),
            &vec!["x".to_string()]
        );
    }
}
