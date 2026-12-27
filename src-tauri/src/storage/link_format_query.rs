//! FR-LINK-23 链接格式转换的只读查询（在 storage 层集中 SQL，command 不直接写 SQL）。
use super::pool::DbPool;
use kp_domain::error::AppError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkFormatRow {
    pub src_rel_path: String,
    pub target_ref: String,
    pub status: String,
    pub dst_rel_path: Option<String>,
    pub line: i64,
}

/// 所有非删除笔记里的 wikilink/embed 行（含 unresolved），按源码顺序。
pub fn link_format_rows(pool: &DbPool) -> Result<Vec<LinkFormatRow>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT f.rel_path, l.target_ref, l.status, d.rel_path, l.line \
                 FROM link l JOIN file f ON f.id = l.src_file_id \
                 LEFT JOIN file d ON d.id = l.dst_file_id \
                 WHERE f.kind = 'note' AND f.deleted = 0 \
                 ORDER BY f.rel_path, l.line, l.col, l.id",
            )
            .map_err(|e| AppError::db_with("准备链接格式查询", &e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(LinkFormatRow {
                    src_rel_path: r.get(0)?,
                    target_ref: r.get(1)?,
                    status: r.get(2)?,
                    dst_rel_path: r.get(3)?,
                    line: r.get(4)?,
                })
            })
            .map_err(|e| AppError::db_with("执行链接格式查询", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取链接格式查询", &e))
    })
}

/// 全部非删除文件的 rel_path（含附件；用于最短名冲突判定）。
pub fn active_file_rel_paths(pool: &DbPool) -> Result<Vec<String>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare("SELECT rel_path FROM file WHERE deleted = 0 ORDER BY rel_path")
            .map_err(|e| AppError::db_with("准备文件名查询", &e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| AppError::db_with("执行文件名查询", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取文件名查询", &e))
    })
}
