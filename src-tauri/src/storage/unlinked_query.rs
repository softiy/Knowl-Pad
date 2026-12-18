//! FR-LINK-16：扫描所有未删除笔记的候选路径（纯索引只读；正文由命令层从 Vault 文件读取）。
use super::pool::DbPool;
use kp_domain::error::AppError;

pub fn all_note_paths(pool: &DbPool) -> Result<Vec<String>, AppError> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT rel_path FROM file WHERE deleted = 0 AND kind = 'note' ORDER BY rel_path",
            )
            .map_err(|e| AppError::db_with("准备未链接提及候选列表", &e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| AppError::db_with("执行未链接提及候选查询", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取未链接提及候选", &e))
    })
}
