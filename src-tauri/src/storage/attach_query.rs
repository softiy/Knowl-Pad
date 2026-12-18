//! 附件未引用查询（FR-ATTACH-09；只读索引）。

use super::pool::DbPool;
use kp_domain::error::AppError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreferencedAttachmentRow {
    pub rel_path: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
}

/// 未被任何非 ambiguous 链接作为目标引用的非笔记文件（附件/其他），按 relPath 升序。
pub fn unreferenced_attachments(pool: &DbPool) -> Result<Vec<UnreferencedAttachmentRow>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT f.rel_path, f.name, f.ext, f.kind, f.size_bytes, f.mtime_ms FROM file f \
                 WHERE f.deleted = 0 AND f.kind <> 'note' \
                 AND NOT EXISTS (SELECT 1 FROM link l WHERE l.dst_file_id = f.id AND l.status <> 'ambiguous') \
                 ORDER BY f.rel_path",
            )
            .map_err(|e| AppError::db_with("准备未引用附件查询", &e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(UnreferencedAttachmentRow {
                    rel_path: r.get(0)?,
                    name: r.get(1)?,
                    ext: r.get(2)?,
                    kind: r.get(3)?,
                    size_bytes: r.get(4)?,
                    mtime_ms: r.get(5)?,
                })
            })
            .map_err(|e| AppError::db_with("执行未引用附件查询", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取未引用附件结果", &e))
    })
}

/// FR-ATTACH-12：只按附件**文件名**做大小写不敏感子串搜索（不读正文、不进 note_fts）。
/// LIKE 的 `%` / `_` / `\\` 做转义，避免用户输入当通配符；最多返回 50 条，按文件名排序。
pub fn search_attachments_by_name(
    pool: &DbPool,
    query: &str,
) -> Result<Vec<UnreferencedAttachmentRow>, AppError> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let escaped = q
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT f.rel_path, f.name, f.ext, f.kind, f.size_bytes, f.mtime_ms FROM file f \
                 WHERE f.deleted = 0 AND f.kind <> 'note' AND lower(f.name) LIKE ?1 ESCAPE '\\' \
                 ORDER BY lower(f.name), f.rel_path LIMIT 50",
            )
            .map_err(|e| AppError::db_with("准备附件名搜索", &e))?;
        let rows = stmt
            .query_map([&pattern], |r| {
                Ok(UnreferencedAttachmentRow {
                    rel_path: r.get(0)?,
                    name: r.get(1)?,
                    ext: r.get(2)?,
                    kind: r.get(3)?,
                    size_bytes: r.get(4)?,
                    mtime_ms: r.get(5)?,
                })
            })
            .map_err(|e| AppError::db_with("执行附件名搜索", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取附件名搜索结果", &e))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_name_search_matches_name_not_body_and_escapes_like_wildcards() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        std::fs::create_dir_all(root.join("assets")).expect("目录");
        std::fs::write(root.join("assets/My Diagram.PNG"), b"x").expect("大小写文件名");
        std::fs::write(root.join("assets/100% real.txt"), b"x").expect("百分号文件名");
        std::fs::write(root.join("hidden-name.md"), "alpha 在正文里").expect("笔记正文");
        std::fs::write(
            root.join("elsewhere.png"),
            "alpha 只在正文? 文件名也 elsewhere",
        )
        .expect("other");
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");

        let rows = search_attachments_by_name(&pool, "DIAGRAM").expect("查询");
        assert_eq!(
            rows.iter().map(|r| r.rel_path.as_str()).collect::<Vec<_>>(),
            vec!["assets/My Diagram.PNG"]
        );
        assert!(
            search_attachments_by_name(&pool, "alpha")
                .expect("查询")
                .is_empty(),
            "不得搜正文；附件正文里出现也不命中"
        );
        let pct = search_attachments_by_name(&pool, "%").expect("查询");
        assert_eq!(
            pct.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(),
            vec!["100% real.txt"],
            "% 要当字面量不是通配符"
        );
        assert!(search_attachments_by_name(&pool, "  ")
            .expect("空查询")
            .is_empty());
    }

    #[test]
    fn referenced_attachments_are_excluded_but_orphan_and_other_kind_included() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        std::fs::create_dir_all(root.join("assets")).expect("目录");
        std::fs::write(root.join("n.md"), "![[assets/used.png]] [[missing.png]]").expect("笔记");
        std::fs::write(root.join("assets/used.png"), b"used").expect("used");
        std::fs::write(root.join("assets/unused.png"), b"unused").expect("unused");
        std::fs::write(root.join("weird.xyz"), b"other").expect("other");
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        let rows = unreferenced_attachments(&pool).expect("查询");
        let paths: Vec<&str> = rows.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(paths, vec!["assets/unused.png", "weird.xyz"]);
        assert!(rows.iter().any(|r| r.kind == "other"));
        assert!(
            !paths.contains(&"assets/used.png"),
            "被 ![[used.png]] 引用的附件不得列为未引用"
        );
    }
}
