//! 附件未引用查询（FR-ATTACH-09；只读索引 + 标准 Markdown 引用扫描）。

use std::collections::HashSet;
use std::path::Path;

use super::pool::DbPool;
use kp_domain::error::AppError;
use kp_domain::markdown_refs;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreferencedAttachmentRow {
    pub rel_path: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
}

fn path_key(rel_path: &str, fold_case: bool) -> String {
    let normalized = rel_path.replace('\\', "/");
    if fold_case {
        normalized.to_lowercase()
    } else {
        normalized
    }
}

/// 读取所有未删除笔记正文，返回标准 Markdown 图片/链接解析后的 Vault 相对路径键集合。
/// 单篇笔记读不到时只告警跳过（如索引后文件被外部删除），不让整份清单失败。
fn markdown_reference_keys(root: &Path, notes: &[String]) -> HashSet<String> {
    let fold_case = crate::platform::case_insensitive_fs();
    let mut keys = HashSet::new();
    for note in notes {
        let bytes = match std::fs::read(root.join(note)) {
            Ok(bytes) => bytes,
            Err(err) => {
                tracing::warn!(rel_path = %note, error = %err, "读取笔记正文失败，跳过其标准 Markdown 引用扫描");
                continue;
            }
        };
        let content = String::from_utf8_lossy(&bytes);
        for candidate in markdown_refs::resolve_local_refs(&content, note) {
            keys.insert(path_key(&candidate, fold_case));
        }
    }
    keys
}

/// 未被任何非 ambiguous 链接作为目标引用的非笔记文件（附件/其他），按 relPath 升序。
///
/// 「已引用」= ① link 表里的 wikilink/embed；② 笔记正文里的标准 Markdown 图片/链接
/// （不进 link 表）：按笔记目录解析 + Vault 根回退 + 规范化后与 file.rel_path 比对，
/// 大小写按平台文件系统规则折叠（Windows/macOS 不敏感）。
pub fn unreferenced_attachments(
    pool: &DbPool,
    root: &Path,
) -> Result<Vec<UnreferencedAttachmentRow>, AppError> {
    let rows = pool.with_reader(|conn| {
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
    })?;
    if rows.is_empty() {
        return Ok(rows);
    }
    let notes = pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT rel_path FROM file WHERE deleted = 0 AND kind = 'note' ORDER BY rel_path",
            )
            .map_err(|e| AppError::db_with("准备笔记路径查询", &e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| AppError::db_with("执行笔记路径查询", &e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::db_with("读取笔记路径结果", &e))
    })?;
    let referenced = markdown_reference_keys(root, &notes);
    let fold_case = crate::platform::case_insensitive_fs();
    Ok(rows
        .into_iter()
        .filter(|row| !referenced.contains(&path_key(&row.rel_path, fold_case)))
        .collect())
}

/// FR-ATTACH-12：只按附件**文件名**做大小写不敏感子串搜索（不读正文、不进 note_fts）。
/// LIKE 的 % / _ / \ 做转义，避免用户输入当通配符；最多返回 50 条，按文件名排序。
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

    fn write(root: &Path, rel: &str, bytes: &[u8]) {
        let abs = root.join(rel);
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent).expect("目录");
        }
        std::fs::write(abs, bytes).expect("写文件");
    }

    fn unreferenced_paths(root: &Path) -> Vec<String> {
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        unreferenced_attachments(&pool, root)
            .expect("查询")
            .into_iter()
            .map(|r| r.rel_path)
            .collect()
    }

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
        std::fs::write(
            root.join("n.md"),
            "![[assets/used.png]] [[missing.png]]\n\n![图](assets/md-used.png \"标题\")\n\n[PDF](assets/used.pdf)\n",
        )
        .expect("笔记");
        std::fs::write(root.join("assets/used.png"), b"used").expect("used");
        std::fs::write(root.join("assets/md-used.png"), b"md").expect("md-used");
        std::fs::write(root.join("assets/used.pdf"), b"pdf").expect("used-pdf");
        std::fs::write(root.join("assets/unused.png"), b"unused").expect("unused");
        std::fs::write(root.join("weird.xyz"), b"other").expect("other");
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        let rows = unreferenced_attachments(&pool, root).expect("查询");
        let paths: Vec<&str> = rows.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(paths, vec!["assets/unused.png", "weird.xyz"]);
        assert!(rows.iter().any(|r| r.kind == "other"));
        for used in ["assets/used.png", "assets/md-used.png", "assets/used.pdf"] {
            assert!(
                !paths.contains(&used),
                "被引用（wikilink 或标准 Markdown）的 {used} 不得列为未引用"
            );
        }
    }

    #[test]
    fn standard_markdown_only_refs_are_excluded_without_any_link_row() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        write(root, "assets/only-image.png", b"img");
        write(root, "assets/only-pdf.pdf", b"pdf");
        write(root, "assets/unused.png", b"unused");
        write(
            root,
            "note.md",
            "![仅标准图](assets/only-image.png)\n\n[标准链接](assets/only-pdf.pdf)\n".as_bytes(),
        );
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        // 前提：标准 Markdown 引用不会写入 link 表（只靠 link 表会误列为未引用）。
        let link_rows: i64 = pool
            .with_reader(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM link l JOIN file d ON d.id = l.dst_file_id \
                     WHERE d.rel_path IN ('assets/only-image.png', 'assets/only-pdf.pdf')",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| AppError::db_with("统计 link", &e))
            })
            .expect("统计");
        assert_eq!(
            link_rows, 0,
            "标准 Markdown 引用不在 link 表，必须由正文扫描补上"
        );
        let rows = unreferenced_attachments(&pool, root).expect("查询");
        assert_eq!(
            rows.iter().map(|r| r.rel_path.as_str()).collect::<Vec<_>>(),
            vec!["assets/unused.png"],
            "仅被 ![](...) / [x](...) 引用的附件不得列为未引用"
        );
    }

    #[test]
    fn standard_markdown_refs_resolve_from_note_dir_and_vault_root_with_titles_and_encoding() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        write(root, "assets/from-rel.png", b"rel");
        write(root, "assets/from-root.pdf", b"root");
        write(root, "assets/with space.png", b"space");
        write(root, "assets/中文.png", b"cn");
        write(root, "assets/inline-code.png", b"code");
        write(root, "assets/fence.png", b"fence");
        write(root, "assets/comment.png", b"comment");
        write(root, "assets/unused.png", b"unused");
        write(
            root,
            "notes/sub/note.md",
            "![相对](../../assets/from-rel.png)\n\
             [根回退](assets/from-root.pdf \"说明\")\n\
             [空格](<assets/with space.png> 'title')\n\
             ![编码](assets/%E4%B8%AD%E6%96%87.png)\n\
             ![远程](https://example.com/x.png)\n\
             \x60![行内](assets/inline-code.png)\x60\n\
             \x60\x60\x60\n![围栏](assets/fence.png)\n\x60\x60\x60\n\
             <!-- ![注释](assets/comment.png) -->\n"
                .as_bytes(),
        );
        assert_eq!(
            unreferenced_paths(root),
            vec![
                "assets/comment.png",
                "assets/fence.png",
                "assets/inline-code.png",
                "assets/unused.png",
            ],
            "笔记目录解析 + Vault 根回退 + title/尖括号/URL 编码都要识别；代码与注释里的不算"
        );
    }

    #[test]
    fn standard_markdown_case_matching_follows_platform_case_rules() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        write(root, "assets/used.png", b"used");
        write(root, "assets/unused.png", b"unused");
        write(root, "note.md", "![大写](ASSETS/USED.PNG)\n".as_bytes());
        let paths = unreferenced_paths(root);
        if crate::platform::case_insensitive_fs() {
            assert_eq!(
                paths,
                vec!["assets/unused.png"],
                "Windows/macOS 大小写不敏感"
            );
        } else {
            assert_eq!(
                paths,
                vec!["assets/unused.png", "assets/used.png"],
                "大小写敏感平台不把大写路径当作同一文件"
            );
        }
    }

    #[test]
    fn unreadable_note_is_skipped_while_wikilink_exclusions_still_apply() {
        let dir = tempfile::tempdir().expect("临时目录");
        let root = dir.path();
        write(root, "assets/wiki-used.png", b"wiki");
        write(root, "assets/md-used.png", b"md");
        write(root, "wiki.md", "![[assets/wiki-used.png]]\n".as_bytes());
        write(
            root,
            "gone.md",
            "![将消失的笔记](assets/md-used.png)\n".as_bytes(),
        );
        let pool = crate::storage::index::open(root).expect("索引库");
        crate::index_engine::full_index(&pool, root, |_, _| {}).expect("全量索引");
        std::fs::remove_file(root.join("gone.md")).expect("删除笔记");
        let rows = unreferenced_attachments(&pool, root).expect("查询不应因单篇笔记读不到而失败");
        let paths: Vec<&str> = rows.iter().map(|r| r.rel_path.as_str()).collect();
        assert!(!paths.contains(&"assets/wiki-used.png"), "link 表仍排除");
        assert!(
            paths.contains(&"assets/md-used.png"),
            "读不到的笔记其标准引用扫描跳过，附件保守地留在清单里"
        );
    }
}
