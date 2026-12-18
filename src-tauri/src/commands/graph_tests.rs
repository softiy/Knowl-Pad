//! 图谱域命令的验收用例（M6-01；判据打在命令体/真实索引上，不走假数据）。
//! 主证据：AC-GRAPH-01（500/1200）、图谱口径（D-57）、降级（AC-GRAPH-03 的后端口径）、
//! 局部 1/2/3 跳、filters 与度数不随 filter 变化。

use std::collections::HashMap;
use std::sync::Arc;

use crate::commands::graph::{graph_full_impl, graph_local_impl};
use crate::commands::graph_view::{
    GraphData, GraphFilters, GraphFullArgs, GraphFullResult, GraphLocalArgs,
};
use crate::state::AppState;

fn fixture(files: &[(&str, &str)]) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    for (rel, content) in files {
        let path = root.join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("建目录");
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

fn full(state: &AppState, filters: GraphFilters, limit: Option<u32>) -> GraphFullResult {
    graph_full_impl(
        state,
        GraphFullArgs {
            filters: Some(filters),
            limit,
        },
    )
    .expect("graph_full")
}

fn data(result: GraphFullResult) -> GraphData {
    match result {
        GraphFullResult::Data(d) => d,
        GraphFullResult::TooLarge(t) => panic!("不应降级：{t:?}"),
    }
}

fn local(state: &AppState, rel_path: &str, depth: Option<u32>, filters: GraphFilters) -> GraphData {
    graph_local_impl(
        state,
        GraphLocalArgs {
            rel_path: rel_path.to_string(),
            depth,
            filters: Some(filters),
        },
    )
    .expect("graph_local")
}

fn empty_filters() -> GraphFilters {
    GraphFilters::default()
}

/// AC-GRAPH-01 原文：500 篇笔记、1200 条 resolved 链接；渲染数=500/1200，10 个节点的度数与 SQL 一致。
/// 这里打“后端 graph_full 的 GraphData 与 SQL/命令入口一致”，渲染计数由 M6-2 的组件测试续验。
#[test]
fn ac_graph_01_global_graph_matches_index_counts_and_degrees() {
    let mut files: Vec<(String, String)> = Vec::new();
    for i in 0..500usize {
        let mut content = format!(
            "[[note_{:03}]] [[note_{:03}]]",
            (i + 1) % 500,
            (i + 2) % 500
        );
        if i < 200 {
            content.push_str(&format!(" [[note_{:03}]]", (i + 3) % 500));
        }
        files.push((format!("note_{i:03}.md"), content));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let (_dir, state) = fixture(&refs);
    let d = data(full(&state, empty_filters(), None));
    assert_eq!(d.node_count, 500, "AC-GRAPH-01 的节点数");
    assert_eq!(d.edge_count, 1200, "AC-GRAPH-01 的边数");
    assert_eq!(d.nodes.len(), 500);
    assert_eq!(d.edges.len(), 1200);
    assert!(d.nodes.iter().all(|n| n.kind == "note" && n.degree > 0));

    let degree_by_id: HashMap<&str, u32> =
        d.nodes.iter().map(|n| (n.id.as_str(), n.degree)).collect();
    let pool = state.index_db().expect("pool");
    for i in [0usize, 7, 19, 41, 83, 127, 199, 257, 383, 499] {
        let rel = format!("note_{i:03}.md");
        let (id, sql_degree): (i64, i64) = pool
            .with_reader(|conn| {
                let id = conn
                    .query_row("SELECT id FROM file WHERE rel_path=?1", [&rel], |r| r.get(0))
                    .map_err(|e| kp_domain::error::AppError::db_with("取 file.id", &e))?;
                let n = conn
                    .query_row(
                        "SELECT COUNT(*) FROM link WHERE status='resolved' AND (src_file_id=?1 OR dst_file_id=?1)",
                        [id],
                        |r| r.get(0),
                    )
                    .map_err(|e| kp_domain::error::AppError::db_with("取度数", &e))?;
                Ok((id, n))
            })
            .expect("SQL 度数");
        let got = degree_by_id
            .get(format!("note:{id}").as_str())
            .copied()
            .unwrap_or(u32::MAX);
        assert_eq!(
            got as i64, sql_degree,
            "节点 {rel} 的度数需与 AC-GRAPH-01 的 SQL 相等"
        );
    }
}

/// D-57：附件不作节点、ambiguous 不入边、dangling 默认不画、showDangling 才生成 ghost 且去重。
#[test]
fn graph_only_notes_and_resolved_note_links_with_optional_ghosts() {
    let (_dir, state) = fixture(&[
        ("a.md", "[[b]] ![[pic.png]] [[missing]] [[GHOST]] [[dup]]"),
        ("b.md", "正文"),
        ("g1/dup.md", "1"),
        ("g2/dup.md", "2"),
        ("pic.png", "not really an image"),
    ]);
    let d = data(full(&state, empty_filters(), None));
    assert_eq!(
        d.node_count, 4,
        "a,b + 两个 dup 笔记；附件不进节点，ghost 默认关闭"
    );
    assert!(d
        .nodes
        .iter()
        .all(|n| n.kind == "note" && n.rel_path.as_deref() != Some("pic.png")));
    assert_eq!(
        d.edge_count, 1,
        "只有 a→b：附件嵌入/ambig/dangling 都不入 resolved 笔记边"
    );
    let a = d
        .nodes
        .iter()
        .find(|n| n.rel_path.as_deref() == Some("a.md"))
        .expect("a 节点");
    assert_eq!(a.degree, 1, "a 的全图度数只算 resolved 笔记链接行");
    assert!(!a.orphan);

    let mut f = empty_filters();
    f.show_dangling = true;
    let g = data(full(&state, f, None));
    assert_eq!(g.node_count, 6, "4 notes + ghost(missing) + ghost(ghost)");
    assert_eq!(g.edge_count, 3, "a→b + a→ghost(missing) + a→ghost(ghost)");
    let ghosts: Vec<_> = g.nodes.iter().filter(|n| n.kind == "ghost").collect();
    assert_eq!(ghosts.len(), 2, "大小写不同的 GHOST 必须合成一个幽灵");
    assert!(ghosts
        .iter()
        .any(|n| n.id == "ghost:ghost" && n.label.eq_ignore_ascii_case("ghost")));
    assert!(g
        .edges
        .iter()
        .any(|e| e.status == "dangling" && e.target == "ghost:ghost"));
}

/// 过滤只改可见集合：度数/孤立仍按全图口径；folder / tag / glob / showOrphans 分别生效。
#[test]
fn graph_filters_are_exact_and_degree_does_not_change() {
    let (_dir, state) = fixture(&[
        ("work/a.md", "#项目/alpha [[b]]"),
        ("work/b.md", "#项目/alpha ![[b]]"),
        ("personal/c.md", "#个人 [[a]]"),
        ("alone.md", "#个人"),
    ]);
    let unfiltered = data(full(&state, empty_filters(), None));
    assert_eq!(unfiltered.node_count, 4);
    let a_full = unfiltered
        .nodes
        .iter()
        .find(|n| n.rel_path.as_deref() == Some("work/a.md"))
        .expect("a");
    assert_eq!(a_full.degree, 2, "a: 入 c→a + 出 a→b");
    assert!(unfiltered
        .nodes
        .iter()
        .any(|n| n.rel_path.as_deref() == Some("alone.md") && n.orphan));
    assert!(
        unfiltered
            .nodes
            .iter()
            .find(|n| n.rel_path.as_deref() == Some("work/b.md"))
            .is_some_and(|n| n.degree == 2),
        "b: 出 b→b 自环 1 + 入 a→b"
    );

    let mut f = empty_filters();
    f.folders = vec!["work".into()];
    let work = data(full(&state, f.clone(), None));
    assert_eq!(work.node_count, 2, "folder=work");
    assert_eq!(work.edge_count, 2, "a→b 普通 + b→b 自环(embed)");
    let a_filtered = work.nodes.iter().find(|n| n.id == a_full.id).expect("a");
    assert_eq!(a_filtered.degree, a_full.degree, "过滤后度数不变（D-57）");

    let mut f = empty_filters();
    f.tags = vec!["项目".into()];
    let tagged = data(full(&state, f, None));
    assert_eq!(
        tagged.node_count, 2,
        "按标签：项目/alpha 两篇（祖先登记命中）"
    );

    let mut f = empty_filters();
    f.path_glob = Some("work/*.md".into());
    let globbed = data(full(&state, f, None));
    assert_eq!(globbed.node_count, 2, "glob 锚定且 * 不跨 /");

    let mut f = empty_filters();
    f.show_orphans = false;
    let no_orphans = data(full(&state, f, None));
    assert!(!no_orphans
        .nodes
        .iter()
        .any(|n| n.rel_path.as_deref() == Some("alone.md")));

    let mut f = empty_filters();
    f.show_embeds = false;
    let no_embed = data(full(&state, f, None));
    assert_eq!(no_embed.edge_count, 2, "a→b 与 c→a；b→b embed 隐藏");
    assert!(no_embed.edges.iter().all(|e| e.kind != "embed"));
}

/// AC-GRAPH-03 后端半边：超过 limit 只返 TooLarge（含 nodeCount/threshold，不带数组）；过滤缩小后恢复正常。
#[test]
fn graph_full_degrades_too_large_before_building_arrays_and_can_be_narrowed() {
    let (_dir, state) = fixture(&[
        ("a.md", ""),
        ("b.md", ""),
        ("c.md", ""),
        ("d.md", ""),
        ("e.md", ""),
    ]);
    let result = full(&state, empty_filters(), Some(2));
    match result {
        GraphFullResult::TooLarge(t) => {
            assert!(t.too_large);
            assert_eq!(t.node_count, 5);
            assert_eq!(t.threshold, 2);
        }
        other => panic!("应降级，实得 {other:?}"),
    }
    let mut f = empty_filters();
    f.path_glob = Some("a*".into());
    let narrowed = data(full(&state, f, Some(2)));
    assert_eq!(narrowed.node_count, 1);
    assert_eq!(narrowed.nodes[0].rel_path.as_deref(), Some("a.md"));
    let clamped = full(&state, empty_filters(), Some(0));
    assert!(matches!(clamped, GraphFullResult::TooLarge(t) if t.threshold == 1));
    // 超过阈值必须“只返回计数”；空数组不是 GraphTooLarge 的字段，序列化也只应有三个键。
    let value = serde_json::to_value(full(&state, empty_filters(), Some(2))).expect("序列化");
    let obj = value.as_object().expect("对象");
    assert_eq!(obj.len(), 3);
    assert_eq!(obj.get("tooLarge").and_then(|v| v.as_bool()), Some(true));
}

/// graph_local：无向 N 跳、默认 2、depth 夹紧；中心不因 filters 被移除；缺失中心报 E_FILE_NOT_FOUND。
#[test]
fn graph_local_n_hops_depth_clamp_filters_and_center_preserved() {
    let (_dir, state) = fixture(&[
        ("a.md", "[[b]]"),
        ("b.md", "[[c]]"),
        ("c.md", "[[d]]"),
        ("d.md", ""),
        ("solo.md", ""),
    ]);
    let d1 = local(&state, "b.md", Some(1), empty_filters());
    assert_eq!(d1.node_count, 3, "b 的 1 跳 = a,b,c");
    assert_eq!(d1.edge_count, 2, "a-b, b-c");
    let d2 = local(&state, "b.md", None, empty_filters());
    assert_eq!(d2.node_count, 4, "默认 depth=2 含 d");
    assert_eq!(d2.edge_count, 3);
    let d3 = local(&state, "b.md", Some(3), empty_filters());
    assert_eq!(d3.node_count, 4);
    let d0 = local(&state, "b.md", Some(0), empty_filters());
    assert_eq!(d0.node_count, 3, "depth 0 被夹到 1");

    let mut f = empty_filters();
    f.folders = vec!["nope".into()];
    let centered = local(&state, "b.md", Some(2), f);
    assert_eq!(centered.node_count, 1, "中心始终保留，其余被 filter 掉");
    assert_eq!(centered.edges.len(), 0);

    let err = graph_local_impl(
        &state,
        GraphLocalArgs {
            rel_path: "missing.md".into(),
            depth: None,
            filters: None,
        },
    )
    .expect_err("无中心必须报错");
    assert_eq!(err.0.code(), "E_FILE_NOT_FOUND");
}

#[test]
fn graph_commands_error_when_vault_not_open() {
    let state = AppState::new();
    assert_eq!(
        graph_full_impl(&state, GraphFullArgs::default())
            .expect_err("无 Vault")
            .0
            .code(),
        "E_VAULT_NOT_OPEN"
    );
    assert_eq!(
        graph_local_impl(
            &state,
            GraphLocalArgs {
                rel_path: "a.md".into(),
                depth: None,
                filters: None
            }
        )
        .expect_err("无 Vault")
        .0
        .code(),
        "E_VAULT_NOT_OPEN"
    );
}

/// AC-VAULT-05 图谱部分：真实 20000 篇索引完成后，默认入口只返回阈值降级（不构大图）；
/// 过滤器与中心局部图仍可用。`20k 索引进度/取消旧证据` 不在这里重做。
#[test]
fn ac_vault_05_20k_default_graph_degrades_filter_and_local_still_work() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    std::fs::create_dir_all(root.join("focus")).expect("建 focus 目录");
    for i in 0..20000usize {
        std::fs::write(root.join(format!("bulk_{i:05}.md")), format!("第 {i} 篇\n"))
            .expect("写 bulk 笔记");
    }
    std::fs::write(root.join("focus/center.md"), "[[focus/neighbor]]\n").expect("写 center");
    std::fs::write(root.join("focus/neighbor.md"), "回到 [[focus/center]]\n").expect("写 neighbor");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("首次索引 20k");
    let state = AppState::new();
    state.set_root(Some(root));
    state.set_index_db(Some(Arc::new(pool)));

    let too_large = match full(&state, empty_filters(), None) {
        GraphFullResult::TooLarge(t) => t,
        GraphFullResult::Data(d) => {
            panic!("20000 篇默认应降级，却直接渲染了 {} 节点", d.node_count)
        }
    };
    assert_eq!(
        too_large.node_count, 20002,
        "提示里要含当前节点数（20000 bulk + 2 focus）"
    );
    assert_eq!(too_large.threshold, 3000, "提示里要含默认阈值");
    assert!(too_large.too_large);

    let mut filtered = empty_filters();
    filtered.path_glob = Some("focus/*.md".to_string());
    let data = data(full(&state, filtered.clone(), None));
    assert_eq!(data.node_count, 2, "过滤器缩到 ≤阈值后允许直接渲染");
    assert!(data.nodes.iter().all(|n| n.kind == "note"));

    let local = local(&state, "focus/center.md", None, empty_filters());
    assert_eq!(local.node_count, 2, "默认 2 跳局部图谱应可交互");
    assert!(
        local.edges.iter().any(|e| e.kind == "link"),
        "局部图保留链接边"
    );
}
