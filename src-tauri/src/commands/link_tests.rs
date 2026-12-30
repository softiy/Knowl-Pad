//! 链接查询域命令的测试（判据都打在命令层，见 link.rs 的 DEBT-14 说明）。
//!
//! 覆盖 6 个只读命令：反链（含嵌入过滤与片段）、出链、悬空、歧义（含 linkIds）、
//! 孤立、标题；以及"未打开 Vault"的错误路径。

use std::sync::Arc;

use crate::commands::link::{
    link_ambiguous_list_impl, link_backlinks_impl, link_headings_impl, link_orphan_list_impl,
    link_outgoing_impl,
};
use crate::commands::link_list::link_dangling_list_impl;
use crate::state::AppState;

/// 建临时 Vault + 已建索引的 AppState。
fn fixture(files: &[(&str, &str)]) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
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
    (dir, state)
}

#[test]
fn backlinks_group_by_source_and_split_embeds() {
    let (_d, state) = fixture(&[("A.md", "# 甲\n"), ("B.md", "见 [[A]]\n\n也见 ![[A]]\n")]);
    let all = link_backlinks_impl(&state, "A.md", true).expect("反链");
    assert_eq!(all.len(), 1, "同一个来源归一组");
    assert_eq!(all[0].src_rel_path, "B.md");
    assert_eq!(all[0].link_count, 1, "普通链接");
    assert_eq!(all[0].embed_count, 1, "嵌入单独计数（FR-LINK-15）");
    assert_eq!(all[0].items.len(), 2);
    assert!(all[0].items.iter().any(|i| i.link_kind == "embed"));

    let no_embed = link_backlinks_impl(&state, "A.md", false).expect("反链");
    assert_eq!(
        no_embed[0].embed_count, 0,
        "include_embeds=false 时过滤嵌入"
    );
    assert_eq!(no_embed[0].items.len(), 1);
    assert_eq!(no_embed[0].link_count, 1, "计数与条数必须一致");
}

#[test]
fn backlinks_carry_snippet_and_line() {
    let (_d, state) = fixture(&[("A.md", "# 甲\n"), ("B.md", "第一行\n第二行 [[A]] 尾巴\n")]);
    let groups = link_backlinks_impl(&state, "A.md", true).expect("反链");
    let item = &groups[0].items[0];
    assert_eq!(item.line, 2, "行号 1-based");
    let snippet = item.snippet.as_ref().expect("应带上下文片段（FR-LINK-11）");
    assert_eq!(snippet.highlight_line, 2);
    assert!(
        snippet.lines.iter().any(|l| l.text.contains("[[A]]")),
        "片段里应能看到链接本身"
    );
}

#[test]
fn outgoing_lists_targets_and_status() {
    let (_d, state) = fixture(&[("A.md", "见 [[B]] 与 [[missing]]\n"), ("B.md", "# 乙\n")]);
    let out = link_outgoing_impl(&state, "A.md").expect("出链");
    assert_eq!(out.len(), 2);
    let b = out.iter().find(|o| o.target_ref == "B").expect("B 出链");
    assert_eq!(b.status, "resolved");
    let m = out
        .iter()
        .find(|o| o.target_ref == "missing")
        .expect("missing 出链");
    assert_eq!(m.status, "dangling", "指向不存在的笔记应为 dangling");
}

/// **AC-LINK-05 / FR-LINK-03/04**：删掉目标标题后重新索引 —— 链接仍是 `resolved`，但带 `anchor_missing`；
/// 块 ID 缺失同理；并且命令层把该字段贯通到 IPC 形状（camelCase `anchorMissing`）。
#[test]
fn outgoing_anchor_missing_tracks_heading_and_block_removal() {
    let (dir, state) = fixture(&[
        ("A.md", "见 [[B#某个标题]] 与 [[B#^bid-1]] 与 [[B]]\n"),
        ("B.md", "# 某个标题\n\n段落 ^bid-1\n"),
    ]);
    let before = link_outgoing_impl(&state, "A.md").expect("出链");
    let heading = |rows: &[crate::commands::link_view::OutgoingLink], anchor: &str| {
        rows.iter()
            .find(|o| o.anchor.as_deref() == Some(anchor))
            .cloned()
            .unwrap_or_else(|| panic!("缺少锚点 {anchor} 的出链"))
    };
    let h = heading(&before, "某个标题");
    assert_eq!(h.status, "resolved");
    assert!(!h.anchor_missing, "标题存在时锚点有效");
    assert!(
        !heading(&before, "^bid-1").anchor_missing,
        "块 ID 存在时锚点有效"
    );
    assert!(
        !before
            .iter()
            .find(|o| o.anchor.is_none())
            .expect("无锚点出链")
            .anchor_missing
    );

    // Given/When（AC-LINK-05）：用户修改 B.md 删除了该标题与块 ID，随后索引更新完成。
    std::fs::write(dir.path().join("B.md"), "# 别的标题\n\n普通段落\n").expect("改 B.md");
    let root = state.current_root().expect("Vault 根");
    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(pool.as_ref(), &root, |_, _| {}).expect("重建索引");
    let after = link_outgoing_impl(&state, "A.md").expect("出链");
    let h2 = heading(&after, "某个标题");
    assert_eq!(h2.status, "resolved", "标题被删后链接本身仍是 resolved");
    assert!(h2.anchor_missing, "标题被删后必须带 anchor_missing");
    let b2 = heading(&after, "^bid-1");
    assert_eq!(b2.status, "resolved");
    assert!(b2.anchor_missing, "块 ID 被删后同样 anchor_missing");
}

#[test]
fn dangling_groups_count_refs_and_sources() {
    let (_d, state) = fixture(&[("one.md", "[[ghost]]\n"), ("two.md", "也见 [[ghost]]\n")]);
    let page = link_dangling_list_impl(&state).expect("悬空清单");
    assert_eq!(page.total, 1);
    assert_eq!(page.items.len(), 1);
    let g = &page.items[0];
    assert_eq!(g.target_ref, "ghost");
    assert_eq!(g.ref_count, 2, "两处引用");
    assert_eq!(g.source_count, 2, "来自两篇");
    assert_eq!(g.sample_sources.len(), 2);
}

#[test]
fn ambiguous_lists_candidates_and_link_ids() {
    let (_d, state) = fixture(&[
        ("f1/note.md", "# 一\n"),
        ("f2/note.md", "# 二\n"),
        ("src.md", "见 [[note]]\n"),
    ]);
    let page = link_ambiguous_list_impl(&state).expect("歧义清单");
    assert_eq!(page.total, 1);
    let item = &page.items[0];
    assert_eq!(item.target_ref, "note");
    assert_eq!(
        item.candidates,
        vec!["f1/note.md", "f2/note.md"],
        "候选按路径排序"
    );
    assert_eq!(item.ref_count, 1);
    assert_eq!(item.link_ids.len(), 1, "linkIds 要贯通到命令层（#93）");
}

#[test]
fn debt_26_ambiguous_candidates_are_persisted_and_list_prefers_them() {
    let (_d, state) = fixture(&[
        ("f1/note.md", "# 一\n"),
        ("f2/note.md", "# 二\n"),
        ("src.md", "见 [[note]]\n"),
    ]);
    let pool = state.index_db().expect("pool");
    let stored: String = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT ambiguous_candidates FROM link WHERE status = 'ambiguous'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| kp_domain::error::AppError::db_with("读候选列", &e))
        })
        .expect("存了候选 JSON");
    let ids: Vec<i64> = serde_json::from_str(&stored).expect("JSON ids");
    let mut paths: Vec<String> = Vec::new();
    for id in &ids {
        paths.push(
            pool.with_reader(|conn| {
                conn.query_row("SELECT rel_path FROM file WHERE id=?1", [id], |r| r.get(0))
                    .map_err(|e| kp_domain::error::AppError::db_with("读候选路径", &e))
            })
            .expect("path"),
        );
    }
    assert_eq!(
        paths,
        vec!["f1/note.md".to_string(), "f2/note.md".to_string()]
    );
    let only_first = serde_json::to_string(&vec![ids[0]]).expect("json");
    pool.with_writer(move |conn| {
        conn.execute(
            "UPDATE link SET ambiguous_candidates=?1 WHERE status='ambiguous'",
            [&only_first],
        )
        .map(|_| ())
        .map_err(|e| kp_domain::error::AppError::db_with("改候选列", &e))
    })
    .expect("改");
    let page = link_ambiguous_list_impl(&state).expect("清单");
    assert_eq!(
        page.items[0].candidates,
        vec!["f1/note.md".to_string()],
        "查询必须优先读已存储候选而不是重新按 stem 全量计算"
    );
}

#[test]
fn orphans_list_notes_without_links() {
    let (_d, state) = fixture(&[("solo.md", "没人引用我\n"), ("A.md", "# 甲\n")]);
    let page = link_orphan_list_impl(&state).expect("孤立清单");
    assert!(
        page.items.contains(&"solo.md".to_string()),
        "无入链的笔记应被列出"
    );
}

/// **FR-LINK-21**：孤立判定要计入所有非自环出链（resolved / dangling / ambiguous）；
/// 仅有悬空或歧义出链的笔记**不算**孤立（此前只算 resolved，会误列）。
#[test]
fn orphans_exclude_notes_with_only_dangling_or_ambiguous_outgoing_links() {
    let (_d, state) = fixture(&[
        ("f1/note.md", "# 一\n"),
        ("f2/note.md", "# 二\n"),
        ("dangling.md", "[[ghost]]\n"),
        ("ambiguous.md", "[[note]]\n"),
        ("solo.md", "没人引用我\n"),
    ]);
    let page = link_orphan_list_impl(&state).expect("孤立清单");
    assert!(
        !page.items.contains(&"dangling.md".to_string()),
        "只有悬空出链不算孤立"
    );
    assert!(
        !page.items.contains(&"ambiguous.md".to_string()),
        "只有歧义出链不算孤立"
    );
    assert!(
        page.items.contains(&"solo.md".to_string()),
        "真正无连接的笔记仍要列出"
    );
}

#[test]
fn headings_expose_level_text_anchor_line() {
    let (_d, state) = fixture(&[("A.md", "# 一级\n正文\n## 二级 标题\n")]);
    let heads = link_headings_impl(&state, "A.md").expect("标题");
    assert_eq!(heads.len(), 2);
    assert_eq!(heads[0].level, 1);
    assert_eq!(heads[0].text, "一级");
    assert_eq!(heads[0].line, 1);
    assert_eq!(heads[1].level, 2);
    assert!(!heads[1].anchor.is_empty(), "锚点供 FR-EDITOR-23 补全用");
}

#[test]
fn commands_error_when_vault_not_open() {
    let state = AppState::new();
    for err in [
        link_backlinks_impl(&state, "A.md", true).expect_err("反链应报错"),
        link_dangling_list_impl(&state).expect_err("悬空应报错"),
        link_ambiguous_list_impl(&state).expect_err("歧义应报错"),
        link_orphan_list_impl(&state).expect_err("孤立应报错"),
        link_headings_impl(&state, "A.md").expect_err("标题应报错"),
        link_outgoing_impl(&state, "A.md").expect_err("出链应报错"),
    ] {
        assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
    }
}

/// **审计 L1 的判据**：高亮用的"链接字符数"必须按各部件精确累加，
/// 而不是一律 target + 4 —— 否则带别名/锚点/嵌入的链接高亮区间会偏短。
#[test]
fn link_text_len_matches_each_wikilink_form() {
    use crate::commands::link_text::link_text_len;
    // [[目标]]：2 + 2 + 2
    assert_eq!(link_text_len("目标", None, None, false), 2 + 4);
    // [[目标#小节]]：多出 '#' + 小节
    assert_eq!(
        link_text_len("目标", Some("小节"), None, false),
        2 + 4 + 1 + 2
    );
    // [[目标|别名]]：多出 '|' + 别名
    assert_eq!(
        link_text_len("目标", Some("小节"), Some("别名"), false),
        2 + 4 + 1 + 2 + 1 + 2
    );
    // ![[目标]]：再多一个叹号
    assert_eq!(link_text_len("目标", None, None, true), 2 + 4 + 1);
    // 与真实原文对照（最直接的判据：算出来的长度必须正好覆盖 [[…]]）
    for (raw, target, anchor, alias, embed) in [
        ("[[目标]]", "目标", None, None, false),
        ("[[目标#小节]]", "目标", Some("小节"), None, false),
        ("[[目标|别名]]", "目标", None, Some("别名"), false),
        ("![[目标]]", "目标", None, None, true),
    ] {
        let n = link_text_len(target, anchor, alias, embed);
        assert_eq!(n, raw.chars().count(), "「{raw}」的字符数应为 {n}");
    }
}
