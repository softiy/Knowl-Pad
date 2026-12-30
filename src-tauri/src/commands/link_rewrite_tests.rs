//! 改写域命令的测试（DEBT-14 的做法：命令体已抽成接收 \`&AppState\` 的函数，可直接调用）。
//!
//! 覆盖门禁 15b 关心的行为面：两阶段（预览 → 一次性执行）、TTL、回滚（含撤销改名）、
//! 歧义消解的"只改一处"、以及各错误路径。

use std::sync::Arc;

use crate::commands::link::{link_ambiguous_list_impl, link_backlinks_impl};
use crate::commands::link_list::link_dangling_list_impl;
use crate::commands::link_resolve::link_resolve_ambiguous_impl;
use crate::commands::link_rewrite::{
    link_rewrite_apply_impl, link_rewrite_preview_impl, RenameSpec,
};
use crate::commands::link_rewrite_store::{
    link_rewrite_rollback_impl, next_id, put_preview, take_preview, StoredPreview,
};
use crate::state::AppState;

/// 临时 Vault + 已建索引的 AppState（命令体要的就是"根 + 索引库"）。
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
    state.set_root(Some(root.clone()));
    state.set_index_db(Some(Arc::new(pool)));
    (dir, state)
}

fn read(root: &std::path::Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).expect("读文件")
}

/// 模拟文件监听对改名/移动的收尾：全量索引不会清理磁盘上已不存在的旧 file 行，
/// 而真实应用里旧路径行由监听增量 `Renamed` 删除。用例在 reindex 前清掉旧行，避免同名/同别名
/// 的幽灵行把本应唯一的解析变成歧义（这不是改写器的职责，也不应让断言依赖幽灵行）。
fn purge_stale_file_rows(pool: &crate::storage::pool::DbPool, root: &std::path::Path) {
    let stale: Vec<String> = pool
        .with_reader(|conn| {
            let mut stmt = conn
                .prepare("SELECT rel_path FROM file")
                .map_err(|e| kp_domain::error::AppError::db(&format!("列出旧索引行失败：{e}")))?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| kp_domain::error::AppError::db(&format!("读取旧索引行失败：{e}")))?;
            let mut out = Vec::new();
            for row in rows {
                let rel = row
                    .map_err(|e| kp_domain::error::AppError::db(&format!("读取旧路径失败：{e}")))?;
                if !root.join(&rel).exists() {
                    out.push(rel);
                }
            }
            Ok(out)
        })
        .expect("列出旧索引行");
    if stale.is_empty() {
        return;
    }
    pool.with_writer(move |conn| {
        for rel in &stale {
            conn.execute(
                "DELETE FROM file WHERE rel_path = ?1",
                rusqlite::params![rel],
            )
            .map_err(|e| kp_domain::error::AppError::db(&format!("清理旧索引行失败：{e}")))?;
        }
        Ok(())
    })
    .expect("清理旧索引行");
}

/// 预览 → 执行：文件被改写、备份产生、operation 已登记。
#[test]
fn preview_then_apply_rewrites_and_registers_operation() {
    let (dir, state) = fixture(&[
        ("A.md", "# 甲\n"),
        ("one.md", "见 [[A]]\n"),
        ("two.md", "也见 [[A|别名]]\n"),
    ]);
    let root = dir.path();
    let preview =
        link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览应成功");
    assert_eq!(preview.file_count, 2, "两个文件各有一处");
    assert_eq!(preview.span_count, 2);
    assert!(!preview.preview_id.is_empty(), "必须给出 preview_id");

    let result =
        link_rewrite_apply_impl(&state, preview.preview_id.clone(), None).expect("执行应成功");
    assert_eq!(result.file_count, 2);
    assert_eq!(result.span_count, 2);
    assert!(read(root, "one.md").contains("[[B]]"));
    assert!(read(root, "two.md").contains("[[B|别名]]"), "别名保留");
    assert!(
        std::path::Path::new(&format!("{}/.knowlpad/backup", root.display())).exists(),
        "备份目录必须产生（FR-FILE-21 ①）"
    );
    assert!(
        result.operation_id.starts_with("op"),
        "operation_id 应有前缀"
    );
}

/// **一次性消费**：同一个 preview_id 第二次执行必须 E_PREVIEW_EXPIRED（PRD §5.3.3）。
#[test]
fn apply_is_one_shot() {
    let (_d, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let p = link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    link_rewrite_apply_impl(&state, p.preview_id.clone(), None).expect("第一次应成功");
    let err =
        link_rewrite_apply_impl(&state, p.preview_id.clone(), None).expect_err("第二次必须失败");
    assert_eq!(err.0.code(), "E_PREVIEW_EXPIRED");
}

/// 未知 preview_id 同样是 E_PREVIEW_EXPIRED（不区分"没预览过"与"已消费"，PRD 只给一个码）。
#[test]
fn unknown_preview_id_is_expired() {
    let (_d, state) = fixture(&[("A.md", "# 甲\n")]);
    let err =
        link_rewrite_apply_impl(&state, "p-does-not-exist".into(), None).expect_err("必须失败");
    assert_eq!(err.0.code(), "E_PREVIEW_EXPIRED");
}

/// TTL：过期的预览必须取不到（技术方案 §6.1.1 的 10 分钟）。
#[test]
fn expired_preview_is_dropped() {
    let (_d, state) = fixture(&[("A.md", "# 甲\n")]);
    let id = next_id("ptest");
    put_preview(
        &state,
        id.clone(),
        StoredPreview {
            created_at_ms: 0, // 1970：必然过期
            vault_root: std::path::PathBuf::from("C:/whatever"),
            from_ref: "A".into(),
            to_ref: "B".into(),
            rename: None,
            mtimes: Vec::new(),
            plan: kp_domain::link_rewrite_apply::RewritePlan::default(),
        },
    );
    assert!(take_preview(&state, &id).is_none(), "过期预览不得返回");
    assert!(take_preview(&state, &id).is_none(), "取走后再取也没有");
}

/// 回滚：把改写过的文件恢复成原文（备份就是为它存在的，AC-FILE-02）。
#[test]
fn rollback_restores_rewritten_file() {
    let (dir, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root = dir.path();
    let p = link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    let r = link_rewrite_apply_impl(&state, p.preview_id.clone(), None).expect("执行");
    assert!(read(root, "one.md").contains("[[B]]"));
    link_rewrite_rollback_impl(&state, r.operation_id.clone()).expect("回滚应成功");
    assert_eq!(read(root, "one.md"), "见 [[A]]\n", "必须恢复成原文");
}

/// 回滚**含改名**的操作：先恢复链接、再把文件改回原名（技术方案 §6.1.3 步骤 4 的顺序）。
#[test]
fn rollback_undoes_rename_too() {
    let (dir, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root = dir.path();
    let rename = RenameSpec {
        from: "A.md".into(),
        to: "B.md".into(),
    };
    let p = link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), Some(rename.clone()))
        .expect("预览");
    let r = link_rewrite_apply_impl(&state, p.preview_id.clone(), Some(rename)).expect("执行");
    assert!(root.join("B.md").exists(), "文件应已改名");
    assert!(read(root, "one.md").contains("[[B]]"));
    link_rewrite_rollback_impl(&state, r.operation_id.clone()).expect("回滚应成功");
    assert!(root.join("A.md").exists(), "文件必须改回原名");
    assert!(!root.join("B.md").exists(), "不得停在新名上");
    assert_eq!(read(root, "one.md"), "见 [[A]]\n", "链接也要恢复");
}

/// 未打开 Vault（没有根）时报 E_VAULT_NOT_OPEN，而不是 panic。
#[test]
fn preview_without_vault_errors() {
    let state = AppState::new();
    let err =
        link_rewrite_preview_impl(&state, "A".into(), "B".into(), None).expect_err("必须失败");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

/// 歧义消解：只改指定那一处，并把目标写成**完整相对路径**（FR-LINK-22 / AC-LINK-05）。
#[test]
fn resolve_ambiguous_rewrites_only_that_occurrence() {
    let (dir, state) = fixture(&[
        ("folder/note.md", "# 候选一\n"),
        ("other/note.md", "# 候选二\n"),
        ("src.md", "首行 [[note]]\n\n第三行 [[note]]\n"),
    ]);
    let root = dir.path();
    // 取一条 ambiguous 链接的 id 与位置
    let pool = state.index_db().expect("索引库");
    let (id, line): (i64, u32) = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT id, line FROM link WHERE status = 'ambiguous' ORDER BY line LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| kp_domain::error::AppError::db(&format!("取歧义链接失败：{e}")))
        })
        .expect("取歧义链接");
    let result = link_resolve_ambiguous_impl(&state, id, "other/note".into()).expect("消解应成功");
    assert_eq!(result.file_count, 1);
    let after = read(root, "src.md");
    assert!(
        after.contains("[[other/note]]"),
        "指定那处应改成完整相对路径：{after}"
    );
    assert_eq!(
        after.matches("[[note]]").count(),
        1,
        "另一处必须原样保留（只改一处）：{after}"
    );
    assert!(line >= 1, "位置来自索引，应为 1-based");
}

/// 不存在的 link_id：报 E_FILE_NOT_FOUND，而不是静默成功。
#[test]
fn resolve_unknown_link_errors() {
    let (_d, state) = fixture(&[("a.md", "# 甲\n")]);
    let err = link_resolve_ambiguous_impl(&state, 999_999, "x/y".into()).expect_err("必须失败");
    assert_eq!(err.0.code(), "E_FILE_NOT_FOUND");
}

/// **AC-LINK-04 的 10 篇逐条场景（端到端）**：
/// Vault 中 `folder1/note.md` 与 `folder2/note.md` 同名，另有 **10 篇不同笔记**各写一条 `[[note]]`；
/// 索引完成后 10 条都是 ambiguous（同一组、2 个候选、10 个 link_id）；
/// 用户为**其中一条**指定 `folder2/note.md` → **只改 1 个文件 1 处**，其余 9 篇仍保持 `[[note]]`
/// 且**仍是歧义**（重新索引后 ref_count 从 10 降到 9），源文件已备份（FR-FILE-21），
/// 被指定的目标拿到反链、另一候选没有反链。
#[test]
fn ac_link_04_ten_ambiguous_links_specify_one() {
    let mut files: Vec<(String, String)> = vec![
        ("folder1/note.md".into(), "# 候选一\n".into()),
        ("folder2/note.md".into(), "# 候选二\n".into()),
    ];
    for i in 0..10 {
        files.push((
            format!("notes/n{i:02}.md"),
            format!("# 来源 {i}\n\n见 [[note]]\n"),
        ));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let (dir, state) = fixture(&refs);
    let root = dir.path();
    let chosen_src = "notes/n05.md";

    // ① 歧义清单：1 组、10 篇各一处引用、2 个候选、10 个 link_id
    let page = link_ambiguous_list_impl(&state).expect("歧义清单");
    assert_eq!(page.total, 1, "同目标名归一组");
    let item = &page.items[0];
    assert_eq!(item.target_ref, "note");
    assert_eq!(item.ref_count, 10, "10 篇不同笔记各一条歧义链接");
    assert_eq!(
        item.candidates,
        vec!["folder1/note.md", "folder2/note.md"],
        "2 个候选"
    );
    assert_eq!(item.link_ids.len(), 10, "每条都要有 id 才能逐条指定");

    // ② 为 notes/n05.md 里的那一条指定 folder2/note.md
    let chosen: i64 = state
        .index_db()
        .expect("索引库")
        .with_reader(|conn| {
            conn.query_row(
                "SELECT l.id FROM link l JOIN file f ON f.id = l.src_file_id \
                 WHERE l.status = 'ambiguous' AND f.rel_path = ?1",
                rusqlite::params![chosen_src],
                |r| r.get(0),
            )
            .map_err(|e| kp_domain::error::AppError::db(&format!("取指定歧义链接失败：{e}")))
        })
        .expect("取指定歧义链接");
    assert!(item.link_ids.contains(&chosen), "链接 id 必须来自歧义清单");
    let result =
        link_resolve_ambiguous_impl(&state, chosen, "folder2/note.md".into()).expect("消解");
    assert_eq!(result.file_count, 1, "只改一个文件");
    assert_eq!(result.span_count, 1, "只改一处");

    // ③ 10 篇里恰好 1 篇变成 [[folder2/note]]，其余 9 篇保持 [[note]]（仍歧义）
    for i in 0..10 {
        let rel = format!("notes/n{i:02}.md");
        let after = read(root, &rel);
        if rel == chosen_src {
            assert_eq!(
                after.matches("[[folder2/note]]").count(),
                1,
                "只改指定那一条"
            );
            assert_eq!(
                after.matches("[[note]]").count(),
                0,
                "指定那篇不再保留旧写法"
            );
        } else {
            assert_eq!(
                after.matches("[[note]]").count(),
                1,
                "其余 9 篇各有一条保持原样：{rel}"
            );
            assert!(
                !after.contains("[[folder2/note]]"),
                "其余 9 篇不得被顺带改写：{rel}"
            );
        }
    }

    // ④ 备份必须产生（AC-LINK-04 的"已备份"）
    let backup_root = root.join(".knowlpad/backup");
    assert!(backup_root.exists(), "改写前必须备份");

    // ⑤ 重新索引后：歧义从 10 条降到 9 条（仍是同一组、同样 2 个候选）
    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    let page2 = link_ambiguous_list_impl(&state).expect("歧义清单");
    assert_eq!(page2.total, 1, "其余 9 条仍归同一歧义组");
    assert_eq!(
        page2.items[0].ref_count, 9,
        "被指定的那条已不再是歧义（10 → 9）"
    );
    assert_eq!(page2.items[0].link_ids.len(), 9, "9 条仍有独立 id");
    assert_eq!(
        page2.items[0].candidates, item.candidates,
        "候选不因消解而改变"
    );

    // ⑥ 目标与反链闭环：folder2/note.md 拿到来自 notes/n05.md 的一条反链；folder1/note.md 没有
    let back = link_backlinks_impl(&state, "folder2/note.md", true).expect("反链");
    assert_eq!(back.len(), 1, "只有被指定的那一篇产生反链");
    assert_eq!(back[0].src_rel_path, chosen_src);
    assert_eq!(back[0].link_count, 1);
    let other = link_backlinks_impl(&state, "folder1/note.md", true).expect("另一候选反链");
    assert!(other.is_empty(), "folder1/note.md 不应获得反链");
    let dangling = link_dangling_list_impl(&state).expect("悬空");
    assert_eq!(dangling.total, 0, "歧义消解不应产生悬空链接");
}

/// **AC-LINK-03 的计数断言（端到端）**：重命名并改写后，**反链条数必须保持**且**不得出现死链**。
///
/// 场景：300 篇笔记各有一条 `[[A]]` → 把 `A.md` 改名为 `B.md`（联合操作，FR-FILE-22）→
/// 重新索引后断言：① `B.md` 的反链仍是 **300 组**（每篇一处）；② 悬空清单为**空**（没有死链）；
/// ③ 歧义清单为空；④ 旧名 `A.md` 不再有任何反链。
#[test]
fn ac_link_03_rename_keeps_all_backlinks_and_leaves_no_dead_links() {
    let mut files: Vec<(String, String)> = vec![("A.md".into(), "# 甲\n".into())];
    for i in 0..300 {
        files.push((
            format!("notes/n{i:03}.md"),
            format!("# 笔记 {i}\n\n见 [[A]]\n"),
        ));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let (dir, state) = fixture(&refs);
    let root = dir.path();

    // ① 改名前的反链：300 组
    let before = link_backlinks_impl(&state, "A.md", true).expect("反链");
    assert_eq!(before.len(), 300, "300 篇各有一条反链");
    assert_eq!(before.iter().map(|g| g.link_count).sum::<usize>(), 300);

    // ② 改名 + 改写（一次可回滚操作）
    let rename = RenameSpec {
        from: "A.md".into(),
        to: "B.md".into(),
    };
    let preview =
        link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), Some(rename.clone()))
            .expect("预览");
    assert_eq!(preview.file_count, 300, "300 个文件都要改写");
    assert_eq!(preview.span_count, 300, "共 300 处");
    link_rewrite_apply_impl(&state, preview.preview_id.clone(), Some(rename)).expect("执行");
    assert!(root.join("B.md").exists(), "文件已改名");

    // ③ 重新索引后：反链仍 300 组、无死链、无歧义、旧名无残留
    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    let after = link_backlinks_impl(&state, "B.md", true).expect("反链");
    assert_eq!(after.len(), 300, "改名后反链条数必须保持（AC-LINK-03）");
    assert_eq!(
        after.iter().map(|g| g.link_count).sum::<usize>(),
        300,
        "总数也不能少"
    );
    assert!(
        after
            .iter()
            .all(|g| g.items.iter().all(|i| i.snippet.is_some())),
        "每条反链都还能取到片段，说明指向的是真实文件"
    );
    let dangling = link_dangling_list_impl(&state).expect("悬空");
    assert_eq!(dangling.total, 0, "改名 + 改写后不得留下死链");
    let ambiguous = link_ambiguous_list_impl(&state).expect("歧义");
    assert_eq!(ambiguous.total, 0, "也不应变成歧义");
    let old = link_backlinks_impl(&state, "A.md", true).expect("旧名反链");
    assert!(old.is_empty(), "旧名不应再有反链");
}

/// **技术方案 §6.1.1 的"逐处 diff 片段"**：预览必须给出每一处的**原文 → 新文**，
/// 而不是只有逐文件处数；并且每处带上 1-based 行号、保留别名/锚点。
#[test]
fn preview_carries_per_occurrence_diffs() {
    let (dir, state) = fixture(&[
        ("A.md", "# 甲\n"),
        ("one.md", "第一行\n见 [[A]] 与别的字\n见 [[A|别名]]\n"),
    ]);
    let preview =
        link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    assert_eq!(preview.file_count, 1);
    assert_eq!(preview.span_count, 2);

    let edit = &preview.edits[0];
    assert_eq!(edit.rel_path, "one.md");
    assert_eq!(edit.hits, 2, "处数仍以 hits 为准");
    assert_eq!(edit.occurrences.len(), 2, "两处各给一条差异");
    assert_eq!(edit.occurrences[0].line, 2, "1-based 行号");
    assert_eq!(edit.occurrences[0].before, "[[A]]", "给出的是整条链接");
    assert_eq!(edit.occurrences[0].after, "[[B]]");
    assert_eq!(edit.occurrences[1].line, 3);
    assert_eq!(edit.occurrences[1].before, "[[A|别名]]", "别名一起带上");
    assert_eq!(edit.occurrences[1].after, "[[B|别名]]");
    let _ = dir;
}

/// 载荷控制：单文件差异最多 20 条（完整处数看 hits），避免把上千处全传给前端。
#[test]
fn preview_caps_occurrences_per_file() {
    let mut content = String::from("# 头\n");
    for _ in 0..30 {
        content.push_str("见 [[A]]\n");
    }
    let (_d, state) = fixture(&[("A.md", "# 甲\n"), ("many.md", content.as_str())]);
    let preview =
        link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    let edit = &preview.edits[0];
    assert_eq!(edit.hits, 30, "完整处数不截断");
    assert_eq!(edit.occurrences.len(), 20, "逐处差异截断到 20 条");
}

/// **H2 的判据（技术方案 §6.1.5 的陈旧检测）**：预览之后文件被**外部改过**，
/// 执行必须**中止**，并且**磁盘零改动** —— 不能按旧内容整文件覆盖（P-2 / R-07）。
#[test]
fn apply_aborts_when_a_file_changed_after_preview() {
    let (dir, state) = fixture(&[
        ("A.md", "# 甲\n"),
        ("one.md", "见 [[A]]\n"),
        ("two.md", "也见 [[A]]\n"),
    ]);
    let root = dir.path();
    let p = link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    assert_eq!(p.file_count, 2);

    // 外部改了其中一个文件（模拟用户切到编辑器/同步工具）
    std::thread::sleep(std::time::Duration::from_millis(1100)); // 保证 mtime 真的变化
    std::fs::write(root.join("two.md"), "也见 [[A]]\n外加一行外部修改\n").expect("外部改写");

    let err = link_rewrite_apply_impl(&state, p.preview_id.clone(), None)
        .expect_err("预览后文件被改过，执行必须中止");
    let msg = format!("{err:?}");
    assert!(
        msg.contains("已被外部修改"),
        "错误信息应说明是外部修改导致的（实际：{msg}）"
    );

    // 磁盘零改动：两个文件都还是原样，且没有产生备份
    assert_eq!(
        read(root, "one.md"),
        "见 [[A]]\n",
        "未被外部改的文件也不能动"
    );
    assert_eq!(
        read(root, "two.md"),
        "也见 [[A]]\n外加一行外部修改\n",
        "外部修改必须原样保留"
    );
}
/// **审计 R2 的判据**：回滚时缺备份**不得**静默跳过并返回成功 ——
/// 那样文件仍停在改写后的内容，而 UI 会以为已还原、连回滚按钮都收起来。
#[test]
fn rollback_reports_missing_backup() {
    let (dir, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root = dir.path();
    // 登记一个"操作"，但备份目录里什么都没有（模拟备份被清理）
    let missing_dir = root.join(".knowlpad/backup/link-rewrite-gone");
    std::fs::create_dir_all(&missing_dir).expect("建备份目录");
    crate::commands::link_rewrite_store::put_operation(
        &state,
        "op1".into(),
        crate::commands::link_rewrite_store::StoredOperation {
            backup_dir: missing_dir,
            vault_root: root.to_path_buf(),
            modified: vec!["one.md".into()],
            renamed: None,
        },
    );

    let err = link_rewrite_rollback_impl(&state, "op1".into()).expect_err("缺备份必须报错");
    assert_eq!(err.0.code(), "E_REWRITE_FAILED");
    assert!(
        format!("{err:?}").contains("one.md"),
        "错误里必须点名没能恢复的文件（实际：{err:?}）"
    );
    assert_eq!(
        read(root, "one.md"),
        "见 [[A]]\n",
        "文件内容不应被这次调用改动"
    );
}

#[test]
fn link_format_shortest_preview_apply_backup_rollback_roundtrip() {
    let (dir, state) = fixture(&[
        ("folder/note.md", "# 目标\n"),
        ("index.md", "见 [[folder/note]] 与 ![[folder/note|别名]]\n"),
    ]);
    let root = dir.path();
    let p = crate::commands::link_format::link_format_preview_impl(&state, "shortest".into())
        .expect("预览");
    assert_eq!((p.file_count, p.span_count), (1, 2));
    assert_eq!(p.target_format, "shortest");
    assert!(p.edits[0]
        .occurrences
        .iter()
        .any(|o| o.after.contains("[[note]]")));
    assert!(p.edits[0]
        .occurrences
        .iter()
        .any(|o| o.after.contains("![[note|别名]]")));
    let r = link_rewrite_apply_impl(&state, p.preview_id.clone(), None).expect("执行");
    assert_eq!(read(root, "index.md"), "见 [[note]] 与 ![[note|别名]]\n");
    assert!(root
        .join(".knowlpad/backup")
        .read_dir()
        .unwrap()
        .next()
        .is_some());
    link_rewrite_rollback_impl(&state, r.operation_id).expect("回滚");
    assert_eq!(
        read(root, "index.md"),
        "见 [[folder/note]] 与 ![[folder/note|别名]]\n"
    );
}

#[test]
fn link_format_full_relative_converts_bare_links() {
    let (dir, state) = fixture(&[
        ("folder/note.md", "# 目标\n"),
        ("index.md", "[[note]] ![[note|别名]]\n"),
    ]);
    let p = crate::commands::link_format::link_format_preview_impl(&state, "fullRelative".into())
        .expect("预览");
    assert_eq!((p.file_count, p.span_count), (1, 2));
    link_rewrite_apply_impl(&state, p.preview_id, None).expect("执行");
    assert_eq!(
        read(dir.path(), "index.md"),
        "[[folder/note]] ![[folder/note|别名]]\n"
    );
}

#[test]
fn link_format_skips_anchor_code_and_ambiguous_or_collision_links() {
    let (dir, state) = fixture(&[
        ("folder/note.md", "# 目标\n"),
        ("index.md", "[[folder/note]] [[folder/note#标题]]\n\n`[[folder/note]]`\n\n```\n[[folder/note]]\n```\n"),
    ]);
    let p = crate::commands::link_format::link_format_preview_impl(&state, "shortest".into())
        .expect("预览");
    assert_eq!((p.file_count, p.span_count), (1, 1));
    assert!(p.skipped.iter().any(|s| s.contains("锚点")));
    link_rewrite_apply_impl(&state, p.preview_id, None).expect("执行");
    let after = read(dir.path(), "index.md");
    assert!(after.contains("[[note]]"), "安全链接转换为最短名");
    assert!(after.contains("[[folder/note#标题]]"), "锚点链接原样保持");
    assert!(after.contains("`[[folder/note]]`"), "行内代码不动");
    assert!(after.contains("```\n[[folder/note]]\n```"), "围栏代码不动");

    let (dir2, state2) = fixture(&[
        ("folder/note.md", "# 目标\n"),
        ("other/note.md", "# 另一个\n"),
        ("index.md", "[[folder/note]] [[note]]\n"),
    ]);
    let p2 = crate::commands::link_format::link_format_preview_impl(&state2, "shortest".into())
        .expect("预览");
    assert_eq!((p2.file_count, p2.span_count), (0, 0), "碰撞与歧义不得转");
    assert!(p2.skipped.iter().any(|s| s.contains("同名候选")));
    assert!(p2.skipped.iter().any(|s| s.contains("歧义")));
    assert_eq!(read(dir2.path(), "index.md"), "[[folder/note]] [[note]]\n");
}

#[test]
fn link_format_rejects_unknown_target() {
    let (_dir, state) = fixture(&[("a.md", "# a\n")]);
    let err = crate::commands::link_format::link_format_preview_impl(&state, "weird".into())
        .expect_err("未知格式必须报错");
    assert_eq!(err.0.code(), "E_REWRITE_FAILED");
}

// ── P0-01 / P0-03 / AC-FILE-01：索引感知改名/移动、安全校验与回滚 ─────────────────

fn preview_rename(
    state: &AppState,
    from: &str,
    to: &str,
) -> crate::commands::link_rewrite::RewritePreview {
    link_rewrite_preview_impl(
        state,
        from.into(),
        to.into(),
        Some(RenameSpec {
            from: from.into(),
            to: to.into(),
        }),
    )
    .expect("预览应成功")
}

fn rename_spec(from: &str, to: &str) -> RenameSpec {
    RenameSpec {
        from: from.into(),
        to: to.into(),
    }
}

/// **AC-FILE-01**：`folder/A.md` 同时被 `[[A]]`、`[[A|别名]]`、`[[folder/A#标题]]` 引用时必须全部改写；
/// 围栏与缩进代码块里的引用保持 `A` 不变；回滚恢复改名与全部原文。
#[test]
fn ac_file_01_folder_note_rename_rewrites_bare_alias_and_full_path_refs() {
    let (dir, state) = fixture(&[
        ("folder/A.md", "# 甲\n\n## 标题\n"),
        ("one.md", "见 [[A]]、[[A|别名]]、[[folder/A#标题]]\n"),
        (
            "two.md",
            "```\n[[A]]\n```\n\n    [[A]]\n\n正文见 [[A#标题]]\n",
        ),
    ]);
    let root = dir.path();
    let preview = preview_rename(&state, "folder/A.md", "folder/B.md");
    assert_eq!(preview.file_count, 2, "one.md 与 two.md 都要改");
    assert_eq!(preview.span_count, 4, "3 + 1 处正文引用；2 处代码块不计");
    assert!(
        preview.skipped.is_empty(),
        "不应有被跳过的文件：{:?}",
        preview.skipped
    );
    let frozen = preview.rename.clone().expect("预览必须冻结改名规格");
    assert_eq!(
        (frozen.from.as_str(), frozen.to.as_str()),
        ("folder/A.md", "folder/B.md")
    );

    let result = link_rewrite_apply_impl(
        &state,
        preview.preview_id.clone(),
        Some(rename_spec("folder/A.md", "folder/B.md")),
    )
    .expect("执行应成功");
    assert_eq!((result.file_count, result.span_count), (2, 4));
    assert!(root.join("folder/B.md").exists(), "文件夹内的笔记应改名");
    assert!(!root.join("folder/A.md").exists());
    assert_eq!(
        read(root, "one.md"),
        "见 [[B]]、[[B|别名]]、[[folder/B#标题]]\n",
        "裸词干→新词干；带目录→新相对路径；别名/锚点保留"
    );
    assert_eq!(
        read(root, "two.md"),
        "```\n[[A]]\n```\n\n    [[A]]\n\n正文见 [[B#标题]]\n",
        "围栏与缩进代码块内的 2 处必须保持 A 不变"
    );

    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(
        link_dangling_list_impl(&state).expect("悬空").total,
        0,
        "不得留下死链"
    );
    let back = link_backlinks_impl(&state, "folder/B.md", true).expect("反链");
    assert_eq!(
        back.iter().map(|g| g.link_count).sum::<usize>(),
        4,
        "重命名后 B.md 的反链应与 A.md 重命名前一致"
    );

    // 回滚往返：链接与文件都回到 `folder/A.md` 的原始形态
    link_rewrite_rollback_impl(&state, result.operation_id).expect("回滚应成功");
    assert!(root.join("folder/A.md").exists() && !root.join("folder/B.md").exists());
    assert_eq!(
        read(root, "one.md"),
        "见 [[A]]、[[A|别名]]、[[folder/A#标题]]\n"
    );
    assert_eq!(
        read(root, "two.md"),
        "```\n[[A]]\n```\n\n    [[A]]\n\n正文见 [[A#标题]]\n"
    );
}

/// **AC-FILE-01 字面规模**：300 篇其他笔记 → 298 处非代码块引用（三种形式）+ 2 处代码块引用；
/// 改名后 298 处全部改写、2 处保持 `A`、反链数一致且无死链（独立复评 I-2 要求的原文规模）。
#[test]
fn ac_file_01_literal_300_notes_298_refs_and_2_code_block_refs() {
    let mut files: Vec<(String, String)> = vec![("folder/A.md".into(), "# 甲\n\n## 标题\n".into())];
    let forms = ["见 [[A]]\n", "见 [[A|别名]]\n", "见 [[folder/A#标题]]\n"];
    for i in 0..298 {
        files.push((
            format!("refs/n{i:03}.md"),
            format!("# 笔记 {i}\n\n{}", forms[i % 3]),
        ));
    }
    for i in 0..2 {
        files.push((
            format!("refs/code{i}.md"),
            format!("# 代码块 {i}\n\n```\n[[A]]\n```\n"),
        ));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let (dir, state) = fixture(&refs);
    let root = dir.path();

    let before = link_backlinks_impl(&state, "folder/A.md", true).expect("改名前的反链");
    assert_eq!(
        before.iter().map(|g| g.link_count).sum::<usize>(),
        298,
        "300 篇中有 298 处非代码块引用"
    );

    let preview = preview_rename(&state, "folder/A.md", "folder/B.md");
    assert_eq!(preview.file_count, 298, "只改 298 篇非代码块来源");
    assert_eq!(preview.span_count, 298, "2 处代码块引用不得计入");
    assert!(
        preview.skipped.is_empty(),
        "不应跳过：{:?}",
        preview.skipped
    );
    let result = link_rewrite_apply_impl(
        &state,
        preview.preview_id.clone(),
        Some(rename_spec("folder/A.md", "folder/B.md")),
    )
    .expect("执行应成功");
    assert_eq!((result.file_count, result.span_count), (298, 298));

    for i in 0..298 {
        let expected = match i % 3 {
            0 => "见 [[B]]\n",
            1 => "见 [[B|别名]]\n",
            _ => "见 [[folder/B#标题]]\n",
        };
        assert_eq!(
            read(root, &format!("refs/n{i:03}.md")),
            format!("# 笔记 {i}\n\n{expected}"),
            "第 {i} 篇应更新且保留别名/锚点"
        );
    }
    for i in 0..2 {
        assert_eq!(
            read(root, &format!("refs/code{i}.md")),
            format!("# 代码块 {i}\n\n```\n[[A]]\n```\n"),
            "代码块内引用必须保持 A 不变"
        );
    }

    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(
        link_dangling_list_impl(&state).expect("悬空").total,
        0,
        "不得留下死链"
    );
    let after = link_backlinks_impl(&state, "folder/B.md", true).expect("改名后的反链");
    assert_eq!(
        after.iter().map(|g| g.link_count).sum::<usize>(),
        298,
        "B.md 的反链数量与重命名前 A.md 一致"
    );
    assert!(
        link_backlinks_impl(&state, "folder/A.md", true)
            .expect("旧名反链")
            .is_empty(),
        "旧名不应再有反链"
    );
}

/// **根 A.md 改名**：`[[folder/A]]`（指向 folder/A.md）与 `[[folder/A#标题]]` 不得被误改。
#[test]
fn root_rename_leaves_folder_same_name_links_untouched() {
    let (dir, state) = fixture(&[
        ("A.md", "# 根甲\n"),
        ("folder/A.md", "# 目录甲\n"),
        (
            "root_src.md",
            "根 [[A]] 与别名 [[A|别名]] 与目录 [[folder/A]]\n",
        ),
        ("other/src.md", "[[A]] 与目录锚点 [[folder/A#标题]]\n"),
    ]);
    let root = dir.path();
    let preview = preview_rename(&state, "A.md", "B.md");
    assert_eq!(preview.file_count, 2, "只改真正指向根 A.md 的两个来源");
    assert_eq!(preview.span_count, 3, "根来源 2 处 + other 来源 1 处");
    link_rewrite_apply_impl(
        &state,
        preview.preview_id,
        Some(rename_spec("A.md", "B.md")),
    )
    .expect("执行");
    assert!(root.join("B.md").exists());
    assert!(root.join("folder/A.md").exists(), "同名目录笔记不得被移动");
    assert_eq!(
        read(root, "root_src.md"),
        "根 [[B]] 与别名 [[B|别名]] 与目录 [[folder/A]]\n",
        "指向 folder/A 的链接不得被误改"
    );
    assert_eq!(
        read(root, "other/src.md"),
        "[[B]] 与目录锚点 [[folder/A#标题]]\n",
        "指向 folder/A 的锚点链接不得被误改"
    );

    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(link_dangling_list_impl(&state).expect("悬空").total, 0);
    let back_b = link_backlinks_impl(&state, "B.md", true).expect("反链");
    assert_eq!(
        back_b.iter().map(|g| g.link_count).sum::<usize>(),
        3,
        "B.md 仍有 3 条反链"
    );
    let back_folder = link_backlinks_impl(&state, "folder/A.md", true).expect("目录反链");
    assert_eq!(
        back_folder.iter().map(|g| g.link_count).sum::<usize>(),
        2,
        "folder/A.md 的两条链接原样保留并仍解析到它"
    );
}

/// **目录改名**：目录内自链、互链与外部引用全部改到新路径；回滚先恢复链接再把目录移回。
#[test]
fn directory_rename_rewrites_self_cross_links_and_roundtrips_rollback() {
    let (dir, state) = fixture(&[
        ("dir/A.md", "# A\n自链 [[dir/A]] 与裸 [[A]]\n"),
        ("dir/B.md", "# B\n互链 [[A]] 与自链 [[dir/B]]\n"),
        (
            "index.md",
            "引用 [[dir/A]]、[[A]]、[[A|别名]]、[[dir/A#标题]]、![[dir/A#嵌入]]、[[dir/B]]\n",
        ),
        ("other/ref.md", "指向 [[dir/B|别名B]]\n"),
        ("bare.md", "裸指 [[B]]\n"),
    ]);
    let root = dir.path();
    let preview = preview_rename(&state, "dir", "dir2");
    assert_eq!(preview.file_count, 5, "目录内两篇 + 三个外部来源都要改");
    assert_eq!(preview.span_count, 12, "2+2+6+1+1 处引用");
    let result =
        link_rewrite_apply_impl(&state, preview.preview_id, Some(rename_spec("dir", "dir2")))
            .expect("目录改名 + 改写应成功");
    assert!(
        root.join("dir2").is_dir() && !root.join("dir").exists(),
        "目录应已移动"
    );
    assert_eq!(
        read(root, "dir2/A.md"),
        "# A\n自链 [[dir2/A]] 与裸 [[dir2/A]]\n",
        "被移动笔记内的自链也要改到新路径（含裸词干）"
    );
    assert_eq!(
        read(root, "dir2/B.md"),
        "# B\n互链 [[dir2/A]] 与自链 [[dir2/B]]\n",
        "目录内互链与自链都要改"
    );
    assert_eq!(
        read(root, "index.md"),
        "引用 [[dir2/A]]、[[dir2/A]]、[[dir2/A|别名]]、[[dir2/A#标题]]、![[dir2/A#嵌入]]、[[dir2/B]]\n",
        "旧目录前缀、裸词干、别名、锚点、嵌入都要保留结构并改到新路径"
    );
    assert_eq!(read(root, "other/ref.md"), "指向 [[dir2/B|别名B]]\n");
    assert_eq!(read(root, "bare.md"), "裸指 [[dir2/B]]\n");

    let pool = state.index_db().expect("索引库");
    purge_stale_file_rows(&pool, root);
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(
        link_dangling_list_impl(&state).expect("悬空").total,
        0,
        "目录移动后无死链"
    );
    let back_a = link_backlinks_impl(&state, "dir2/A.md", true).expect("A 反链");
    let a_links: usize = back_a.iter().map(|g| g.link_count).sum();
    let a_embeds: usize = back_a.iter().map(|g| g.embed_count).sum();
    assert_eq!(
        (a_links, a_embeds),
        (7, 1),
        "8 条入链 = 7 条链接 + 1 条嵌入"
    );
    let back_b = link_backlinks_impl(&state, "dir2/B.md", true).expect("B 反链");
    assert_eq!(back_b.iter().map(|g| g.link_count).sum::<usize>(), 4);

    // 回滚：先恢复当前位置（dir2/…）的改写文件，再把 dir2 移回 dir
    link_rewrite_rollback_impl(&state, result.operation_id).expect("回滚应成功");
    assert!(
        root.join("dir").is_dir() && !root.join("dir2").exists(),
        "目录必须移回原名"
    );
    assert_eq!(read(root, "dir/A.md"), "# A\n自链 [[dir/A]] 与裸 [[A]]\n");
    assert_eq!(read(root, "dir/B.md"), "# B\n互链 [[A]] 与自链 [[dir/B]]\n");
    assert_eq!(
        read(root, "index.md"),
        "引用 [[dir/A]]、[[A]]、[[A|别名]]、[[dir/A#标题]]、![[dir/A#嵌入]]、[[dir/B]]\n"
    );
    assert_eq!(read(root, "other/ref.md"), "指向 [[dir/B|别名B]]\n");
    assert_eq!(read(root, "bare.md"), "裸指 [[B]]\n");
    purge_stale_file_rows(&pool, root);
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("回滚后重新索引");
    assert_eq!(link_dangling_list_impl(&state).expect("悬空").total, 0);
    let restored_a = link_backlinks_impl(&state, "dir/A.md", true).expect("恢复反链");
    assert_eq!(
        restored_a
            .iter()
            .map(|g| g.link_count + g.embed_count)
            .sum::<usize>(),
        8,
        "回滚后 8 条入链（含 1 条嵌入）全部恢复"
    );
}

/// **目录移动**到另一父目录（`dir` → `out/moved`）：统一映射到新相对路径并可回滚。
#[test]
fn directory_move_to_other_parent_maps_paths_and_roundtrips() {
    let (dir, state) = fixture(&[("dir/A.md", "# A\n"), ("index.md", "[[dir/A]] 与 [[A]]\n")]);
    let root = dir.path();
    std::fs::create_dir_all(root.join("out")).expect("建目标父目录");
    let preview = preview_rename(&state, "dir", "out/moved");
    assert_eq!((preview.file_count, preview.span_count), (1, 2));
    let result = link_rewrite_apply_impl(
        &state,
        preview.preview_id,
        Some(rename_spec("dir", "out/moved")),
    )
    .expect("目录移动");
    assert!(root.join("out/moved/A.md").exists() && !root.join("dir").exists());
    assert_eq!(
        read(root, "index.md"),
        "[[out/moved/A]] 与 [[out/moved/A]]\n"
    );
    let pool = state.index_db().expect("索引库");
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(link_dangling_list_impl(&state).expect("悬空").total, 0);
    let back = link_backlinks_impl(&state, "out/moved/A.md", true).expect("反链");
    assert_eq!(back.iter().map(|g| g.link_count).sum::<usize>(), 2);
    link_rewrite_rollback_impl(&state, result.operation_id).expect("回滚");
    assert!(root.join("dir/A.md").exists() && !root.join("out/moved").exists());
    assert_eq!(read(root, "index.md"), "[[dir/A]] 与 [[A]]\n");
}

/// **AC-FILE-02 的改名路径**：改写中途写入失败 → 已写文件还原、目录改名撤销、报告点名失败文件。
#[test]
#[allow(clippy::permissions_set_readonly_false)] // 仅还原测试夹具自己设的只读标记
fn rewrite_failure_during_directory_rename_rolls_back_everything() {
    let (dir, state) = fixture(&[
        ("dir/A.md", "# A\n自 [[dir/A]]\n"),
        ("a_src.md", "见 [[dir/A]]\n"),
        ("locked/z_locked.md", "也见 [[dir/A]]\n"),
    ]);
    let root = dir.path();
    // 构造第三个目标「读得到、写不进」：Windows 置只读；Unix 置父目录不可写（见 domain apply 测试）。
    #[cfg(windows)]
    {
        let p = root.join("locked/z_locked.md");
        let mut perm = std::fs::metadata(&p).expect("读权限").permissions();
        perm.set_readonly(true);
        std::fs::set_permissions(&p, perm).expect("置只读");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let p = root.join("locked");
        let mut perm = std::fs::metadata(&p).expect("读目录权限").permissions();
        perm.set_mode(0o555);
        std::fs::set_permissions(&p, perm).expect("父目录置不可写");
    }
    let preview = preview_rename(&state, "dir", "dir2");
    assert_eq!((preview.file_count, preview.span_count), (3, 3));
    let err = link_rewrite_apply_impl(&state, preview.preview_id, Some(rename_spec("dir", "dir2")))
        .expect_err("第三个文件写入失败，整体必须失败");
    // 先恢复权限，避免临时目录清理失败。
    #[cfg(windows)]
    {
        let p = root.join("locked/z_locked.md");
        let mut perm = std::fs::metadata(&p).expect("读权限").permissions();
        perm.set_readonly(false);
        let _ = std::fs::set_permissions(&p, perm);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let p = root.join("locked");
        let mut perm = std::fs::metadata(&p).expect("读目录权限").permissions();
        perm.set_mode(0o755);
        let _ = std::fs::set_permissions(&p, perm);
    }
    let msg = format!("{err:?}");
    assert!(
        msg.contains("locked/z_locked.md"),
        "失败报告必须点名失败文件：{msg}"
    );
    assert!(msg.contains("撤销改名"), "错误信息要说明已撤销改名：{msg}");
    assert!(
        root.join("dir").is_dir() && !root.join("dir2").exists(),
        "目录必须回到旧名"
    );
    assert_eq!(
        read(root, "dir/A.md"),
        "# A\n自 [[dir/A]]\n",
        "已改写的目录内文件必须还原"
    );
    assert_eq!(
        read(root, "a_src.md"),
        "见 [[dir/A]]\n",
        "已改写的来源文件必须还原"
    );
    assert_eq!(read(root, "locked/z_locked.md"), "也见 [[dir/A]]\n");
}

/// 预览即拒绝越界/受保护目录/已存在目标/源不存在，且磁盘零改动。
#[test]
fn preview_rejects_unsafe_rename_with_zero_disk_change() {
    let (dir, state) = fixture(&[
        ("A.md", "# 甲\n"),
        ("B.md", "# 已存在\n"),
        ("one.md", "见 [[A]]\n"),
    ]);
    let root = dir.path();
    let check = |from: &str, to: &str, code: &str| {
        let err =
            link_rewrite_preview_impl(&state, from.into(), to.into(), Some(rename_spec(from, to)))
                .expect_err("非法改名必须拒绝");
        assert_eq!(err.0.code(), code, "{from} → {to} 的错误码");
    };
    check("A.md", "../escaped.md", "E_PATH_OUTSIDE_VAULT");
    check("A.md", "..\\escaped.md", "E_PATH_OUTSIDE_VAULT");
    check("A.md", "/tmp/escaped.md", "E_PATH_OUTSIDE_VAULT");
    check("A.md", "C:\\escaped.md", "E_PATH_OUTSIDE_VAULT");
    check("A.md", ".knowlpad/A.md", "E_PATH_ESCAPE_DENY");
    check("A.md", ".obsidian/A.md", "E_PATH_ESCAPE_DENY");
    check("A.md", ".git/A.md", "E_PATH_ESCAPE_DENY");
    check("A.md", "B.md", "E_FILE_EXISTS");
    check("missing.md", "X.md", "E_FILE_NOT_FOUND");
    check("A.md", "no/such/X.md", "E_FILE_NOT_FOUND");
    assert!(root.join("A.md").exists(), "源文件不得被动过");
    assert_eq!(read(root, "B.md"), "# 已存在\n", "已存在目标不得被覆盖");
    assert_eq!(read(root, "one.md"), "见 [[A]]\n", "预览不得改链接");
    assert!(
        !dir.path().join("escaped.md").exists(),
        "Vault 外不得出现文件"
    );
    assert!(!root.join(".knowlpad/A.md").exists());
    assert!(
        !root.join(".knowlpad/backup").exists(),
        "预览失败不得产生备份"
    );
    // 合法预览成功但仍零改动
    let ok = preview_rename(&state, "A.md", "C.md");
    assert_eq!((ok.file_count, ok.span_count), (1, 1));
    assert!(
        root.join("A.md").exists() && !root.join("C.md").exists(),
        "预览只读"
    );
    assert!(!root.join(".knowlpad/backup").exists());
}

/// 执行阶段：偷换 rename / 预览无 rename 却传 rename 一律拒绝且磁盘零改动；省略 rename 时用冻结规格。
#[test]
fn apply_rejects_rename_tampering_and_uses_frozen_spec_when_omitted() {
    let (dir, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root = dir.path();
    // ① 预览冻结 A→B，执行时偷换成 A→C → 拒绝
    let p = preview_rename(&state, "A.md", "B.md");
    let err = link_rewrite_apply_impl(&state, p.preview_id, Some(rename_spec("A.md", "C.md")))
        .expect_err("偷换改名规格必须拒绝");
    assert_eq!(err.0.code(), "E_REWRITE_FAILED");
    assert!(
        format!("{err:?}").contains("不一致"),
        "错误应说明不一致：{err:?}"
    );
    assert!(
        root.join("A.md").exists() && !root.join("B.md").exists() && !root.join("C.md").exists()
    );
    assert_eq!(read(root, "one.md"), "见 [[A]]\n");
    assert!(
        !root.join(".knowlpad/backup").exists(),
        "被拒绝时不得改动或备份"
    );

    // ② 预览没有 rename，执行时注入 rename → 拒绝
    let p2 = link_rewrite_preview_impl(&state, "A.md".into(), "B.md".into(), None).expect("预览");
    let err2 = link_rewrite_apply_impl(&state, p2.preview_id, Some(rename_spec("A.md", "B.md")))
        .expect_err("注入 rename 必须拒绝");
    assert_eq!(err2.0.code(), "E_REWRITE_FAILED");
    assert!(root.join("A.md").exists() && !root.join("B.md").exists());
    assert_eq!(read(root, "one.md"), "见 [[A]]\n");
    assert!(!root.join(".knowlpad/backup").exists());

    // ③ 预览冻结 A→B，执行省略 rename：使用冻结规格（不得被请求覆盖，也不丢冻结规格）
    let p3 = preview_rename(&state, "A.md", "B.md");
    link_rewrite_apply_impl(&state, p3.preview_id, None).expect("省略 rename 应执行冻结规格");
    assert!(root.join("B.md").exists() && !root.join("A.md").exists());
    assert_eq!(read(root, "one.md"), "见 [[B]]\n");
}

/// 应用前再次校验：预览后目标被占用 / 源被删除 / 计划内文件被外部修改，都必须中止且磁盘零改动。
#[test]
fn apply_revalidates_rename_and_staleness_after_preview() {
    // ① 预览后目标被占用 → E_FILE_EXISTS，不得覆盖
    let (dir, state) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root = dir.path();
    let p = preview_rename(&state, "A.md", "B.md");
    std::fs::write(root.join("B.md"), "外部占用\n").expect("占位");
    let err = link_rewrite_apply_impl(&state, p.preview_id, Some(rename_spec("A.md", "B.md")))
        .expect_err("目标已存在必须拒绝");
    assert_eq!(err.0.code(), "E_FILE_EXISTS");
    assert_eq!(read(root, "B.md"), "外部占用\n", "目标内容不得被覆盖");
    assert!(root.join("A.md").exists());
    assert_eq!(read(root, "one.md"), "见 [[A]]\n");
    assert!(!root.join(".knowlpad/backup").exists());

    // ② 预览后源文件被删除 → E_FILE_NOT_FOUND
    let (dir2, state2) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root2 = dir2.path();
    let p2 = preview_rename(&state2, "A.md", "B.md");
    std::fs::remove_file(root2.join("A.md")).expect("删源");
    let err2 = link_rewrite_apply_impl(&state2, p2.preview_id, Some(rename_spec("A.md", "B.md")))
        .expect_err("源不存在必须拒绝");
    assert_eq!(err2.0.code(), "E_FILE_NOT_FOUND");
    assert_eq!(read(root2, "one.md"), "见 [[A]]\n");
    assert!(!root2.join("B.md").exists());
    assert!(!root2.join(".knowlpad/backup").exists());

    // ③ 预览后计划内文件被外部修改 → 陈旧检测中止（先于改名，磁盘零改动）
    let (dir3, state3) = fixture(&[("A.md", "# 甲\n"), ("one.md", "见 [[A]]\n")]);
    let root3 = dir3.path();
    let p3 = preview_rename(&state3, "A.md", "B.md");
    std::fs::write(root3.join("one.md"), "见 [[A]]\n外部修改\n").expect("外部改写");
    let err3 = link_rewrite_apply_impl(&state3, p3.preview_id, Some(rename_spec("A.md", "B.md")))
        .expect_err("陈旧计划必须中止");
    assert!(
        format!("{err3:?}").contains("已被外部修改"),
        "应报陈旧：{err3:?}"
    );
    assert!(
        root3.join("A.md").exists() && !root3.join("B.md").exists(),
        "不得先改名"
    );
    assert_eq!(
        read(root3, "one.md"),
        "见 [[A]]\n外部修改\n",
        "外部修改必须原样保留"
    );
    assert!(!root3.join(".knowlpad/backup").exists());
}

/// 别名链接（target_ref 是受影响笔记的别名）跳过不改；名字链接照常改。
#[test]
fn rename_skips_alias_target_refs_but_rewrites_name_refs() {
    let (dir, state) = fixture(&[
        ("A.md", "---\naliases: [甲别名]\n---\n# 甲\n"),
        ("src.md", "别名 [[甲别名]] 与名字 [[A]]\n"),
    ]);
    let root = dir.path();
    let preview = preview_rename(&state, "A.md", "B.md");
    assert_eq!(
        (preview.file_count, preview.span_count),
        (1, 1),
        "别名链接不计入改写"
    );
    link_rewrite_apply_impl(
        &state,
        preview.preview_id,
        Some(rename_spec("A.md", "B.md")),
    )
    .expect("执行");
    assert_eq!(
        read(root, "src.md"),
        "别名 [[甲别名]] 与名字 [[B]]\n",
        "别名写法必须保持原样，名字写法改到新名"
    );
    let pool = state.index_db().expect("索引库");
    purge_stale_file_rows(&pool, root);
    crate::index_engine::full_index(&pool, root, |_, _| {}).expect("重新索引");
    assert_eq!(
        link_dangling_list_impl(&state).expect("悬空").total,
        0,
        "别名仍解析到 B.md"
    );
    let back = link_backlinks_impl(&state, "B.md", true).expect("反链");
    assert_eq!(back.iter().map(|g| g.link_count).sum::<usize>(), 2);
}

/// FR-LINK-23：链接格式转换遇到缩进代码块（4 空格 / Tab）里的链接必须跳过不改。
#[test]
fn link_format_skips_indented_code_block_links() {
    let (dir, state) = fixture(&[
        ("folder/note.md", "# 目标\n"),
        (
            "index.md",
            "[[folder/note]]\n\n    [[folder/note]]\n\n\t[[folder/note|别名]]\n",
        ),
    ]);
    let root = dir.path();
    let p = crate::commands::link_format::link_format_preview_impl(&state, "shortest".into())
        .expect("预览");
    assert_eq!((p.file_count, p.span_count), (1, 1), "只有正文那一处可转换");
    link_rewrite_apply_impl(&state, p.preview_id, None).expect("执行");
    let after = read(root, "index.md");
    assert!(after.contains("[[note]]\n"), "正文链接应转换");
    assert!(
        after.contains("    [[folder/note]]\n"),
        "4 空格缩进代码块不得改：{after}"
    );
    assert!(
        after.contains("\t[[folder/note|别名]]\n"),
        "Tab 缩进代码块不得改：{after}"
    );
    assert_eq!(
        after,
        "[[note]]\n\n    [[folder/note]]\n\n\t[[folder/note|别名]]\n"
    );
}
