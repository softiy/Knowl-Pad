//! FR-LINK-16 命令面测试：扫描（别名/大小写/排除）、预览并经 link_rewrite_apply 落地与回滚。
use std::sync::Arc;

use crate::commands::link_rewrite::link_rewrite_apply_impl;
use crate::commands::link_unlinked::{
    unlinked_convert_preview_impl, unlinked_mentions_impl, UnlinkedConvertArgs,
};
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
    let pool = crate::storage::index::open(&root).expect("索引库");
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("首索引");
    let state = AppState::new();
    state.set_root(Some(root));
    state.set_index_db(Some(Arc::new(pool)));
    (vault, state)
}

#[test]
fn finds_aliases_case_insensitive_excludes_self_code_and_wikilink_and_converts_with_preview() {
    let (_v, state) = fixture(&[
        (
            "target.md",
            "---\naliases: [别名甲]\n---\n这里也写 target 但自身不算\n",
        ),
        (
            "notes/source.md",
            "请看 Target；以及 别名甲；`Target` 和 [[Target]]。\n",
        ),
        ("other.md", "Target 和 target 有一次\n"),
    ]);
    let hits = unlinked_mentions_impl(&state, "target.md").expect("扫描");
    assert!(hits.iter().all(|h| h.rel_path != "target.md"), "自身不得算");
    assert!(hits
        .iter()
        .any(|h| h.rel_path == "notes/source.md" && h.matched_text.eq_ignore_ascii_case("target")));
    assert!(hits
        .iter()
        .any(|h| h.rel_path == "notes/source.md" && h.matched_text == "别名甲"));
    let source_hits: Vec<_> = hits
        .iter()
        .filter(|h| h.rel_path == "notes/source.md")
        .collect();
    assert_eq!(
        source_hits.len(),
        2,
        "代码/已有链接里的 Target 不算；只看 2 个纯文本：{source_hits:?}"
    );
    assert_eq!(
        source_hits
            .iter()
            .map(|h| h.matched_text.as_str())
            .collect::<Vec<_>>(),
        vec!["Target", "别名甲"]
    );
    let hit = hits
        .iter()
        .find(|h| h.rel_path == "notes/source.md" && h.matched_text == "别名甲")
        .expect("别名命中");
    let preview = unlinked_convert_preview_impl(
        &state,
        &UnlinkedConvertArgs {
            source_rel_path: hit.rel_path.clone(),
            line: hit.line,
            col: hit.col,
            target_rel_path: "target.md".into(),
        },
    )
    .expect("预览");
    assert_eq!(preview.file_count, 1);
    assert_eq!(preview.span_count, 1);
    let result = link_rewrite_apply_impl(&state, preview.preview_id.clone(), None).expect("应用");
    assert_eq!(result.span_count, 1);
    let after =
        std::fs::read_to_string(state.current_root().unwrap().join("notes/source.md")).expect("读");
    assert!(
        after.contains("[[target|别名甲]]"),
        "转换保留原文字作 alias: {after}"
    );
    let gone = unlinked_convert_preview_impl(
        &state,
        &UnlinkedConvertArgs {
            source_rel_path: "notes/source.md".into(),
            line: hit.line,
            col: hit.col,
            target_rel_path: "target.md".into(),
        },
    )
    .expect_err("已转换不再是未链接提及");
    assert_eq!(gone.0.code(), "E_REWRITE_FAILED");
}

#[test]
fn target_must_exist_and_empty_scan_for_missing_target_is_visible_error() {
    let (_v, state) = fixture(&[("a.md", "x")]);
    let err = unlinked_mentions_impl(&state, "missing.md").expect_err("目标不存在");
    assert_eq!(err.0.code(), "E_FILE_NOT_FOUND");
}
