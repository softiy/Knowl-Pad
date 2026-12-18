//! FR-TAG-11 的命令面测试（真实 Vault + 真实索引）：预览/执行/一次性/陈旧拒绝/备份/重索引删孤儿。
use std::sync::Arc;

use crate::commands::tag_delete::{tag_delete_apply_impl, tag_delete_preview_impl};
use crate::state::AppState;

fn fixture(files: &[(&str, &str)]) -> (tempfile::TempDir, AppState) {
    let vault = tempfile::tempdir().expect("Vault 临时目录");
    let root = vault.path().to_path_buf();
    for (rel, content) in files {
        let path = root.join(rel);
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).expect("建目录");
        }
        std::fs::write(&path, content).expect("写文件");
    }
    let pool = crate::storage::index::open(&root).expect("建索引库");
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("首次索引");
    let state = AppState::new();
    state.set_root(Some(root));
    state.set_index_db(Some(Arc::new(pool)));
    (vault, state)
}

fn read(state: &AppState, rel: &str) -> String {
    std::fs::read_to_string(state.current_root().expect("根").join(rel)).expect("读文件")
}

fn files_under(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    fn walk(p: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        if let Ok(rd) = std::fs::read_dir(p) {
            for e in rd.flatten() {
                let q = e.path();
                if q.is_dir() {
                    walk(&q, out);
                } else {
                    out.push(q);
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, &mut out);
    out
}

#[test]
fn preview_apply_deletes_tag_and_descendants_everywhere_backs_up_and_reindex_removes_orphan() {
    let (_v, state) = fixture(&[
        ("a.md", "---\ntags: [old, 其他]\n---\n\n正文 #old\n"),
        ("b.md", "#old/name 与 #oldname 与 #OLD\n"),
        ("keep.md", "#其他 不动\n"),
    ]);
    let preview = tag_delete_preview_impl(&state, "old".into()).expect("预览");
    assert_eq!(preview.file_count, 2);
    assert_eq!(
        preview.span_count, 4,
        "a 的 frontmatter+正文 + b 的 #old/name + #OLD"
    );
    let result =
        tag_delete_apply_impl(&state, "old".into(), preview.preview_id.clone()).expect("执行");
    assert_eq!(result.file_count, 2);
    assert_eq!(result.span_count, 4);
    assert!(
        !read(&state, "a.md").contains("old"),
        "正文与 frontmatter 的 old 应删"
    );
    assert!(read(&state, "a.md").contains("其他"), "其它 tag 不能误删");
    let b = read(&state, "b.md");
    assert!(!b.contains("#old/name") && !b.contains("#OLD"));
    assert!(b.contains("#oldname"), "无斜杠的相似名不是子孙，不能删");
    assert_eq!(read(&state, "keep.md"), "#其他 不动\n");
    let backup = state
        .current_root()
        .unwrap()
        .join(kp_domain::vault_paths::INTERNAL_DIR)
        .join(kp_domain::vault_paths::BACKUP_DIR);
    assert_eq!(files_under(&backup).len(), 2, "apply 前两个文件都有备份");
    let pool = state.index_db().expect("pool");
    let root = state.current_root().unwrap();
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("重索引");
    assert!(
        crate::storage::tag_query::files_with_tag(&pool, "old")
            .expect("查")
            .is_empty(),
        "重索引后标签无引用"
    );
}

#[test]
fn rejects_missing_tag_invalid_norm_and_unknown_or_consumed_preview() {
    let (_v, state) = fixture(&[("a.md", "#old\n")]);
    let missing = tag_delete_preview_impl(&state, "nope".into()).expect_err("不存在应拒绝");
    assert_eq!(missing.0.code(), "E_FILE_NOT_FOUND");
    let invalid = tag_delete_preview_impl(&state, "  # ".into()).expect_err("非法键应拒绝");
    assert_eq!(invalid.0.code(), "E_INVALID_FILENAME");
    let bad = tag_delete_apply_impl(&state, "old".into(), "not-a-preview".into())
        .expect_err("未知 preview");
    assert_eq!(bad.0.code(), "E_PREVIEW_EXPIRED");
    let preview = tag_delete_preview_impl(&state, "old".into()).expect("预览");
    let wrong = tag_delete_apply_impl(&state, "old/name".into(), preview.preview_id.clone())
        .expect_err("参数不一致");
    assert_eq!(wrong.0.code(), "E_REWRITE_FAILED");
}

#[test]
fn stale_file_after_preview_aborts_before_write_and_preview_is_one_time() {
    let (_v, state) = fixture(&[("a.md", "#old\n")]);
    let preview = tag_delete_preview_impl(&state, "old".into()).expect("预览");
    std::fs::write(state.current_root().unwrap().join("a.md"), "#old changed\n").expect("外部改");
    let err = tag_delete_apply_impl(&state, "old".into(), preview.preview_id.clone())
        .expect_err("陈旧应拒绝");
    assert!(
        err.0.code() == "E_REWRITE_FAILED" || err.0.code() == "E_WRITE_CONFLICT",
        "{}",
        err.0.code()
    );
    assert_eq!(read(&state, "a.md"), "#old changed\n", "拒绝时不得写盘");
    let again = tag_delete_apply_impl(&state, "old".into(), preview.preview_id.clone())
        .expect_err("预览已消费");
    assert_eq!(again.0.code(), "E_PREVIEW_EXPIRED");
}
