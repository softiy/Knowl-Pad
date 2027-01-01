//! 索引引擎测试：**真实临时 Vault**（不手搓 SQL、不猜 DDL —— 走 `index_file` 的真实数据面）。

use std::fs;
use std::path::Path;
use std::time::Duration;

use crate::index_engine::{
    full_index, full_index_cancellable, full_index_with_timeout, scan_vault, IndexMode,
};
use crate::index_scan::MAX_NOTE_BYTES;
use crate::storage::index::open;
use crate::storage::pool::DbPool;

fn write_note(root: &Path, rel: &str, content: &str) {
    let p = root.join(rel);
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).expect("建目录");
    }
    fs::write(p, content).expect("写笔记");
}

/// 三篇笔记 + 两个同名 stem（用于歧义）+ 应被忽略的目录与非 Markdown 文件。
fn setup_vault() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    write_note(
        root,
        "a.md",
        "---\ntags: [项目/甲]\n---\n# 标题甲\n\n正文 [[b]] 与 [[missing]] 与 [[c]]\n\n#标签一\n\n段落内容 ^blk1\n",
    );
    write_note(root, "b.md", "# 标题乙\n\n指向 [[a|别名]]\n");
    write_note(root, "sub/c.md", "# 子目录\n\n同名之一\n");
    write_note(root, "other/c.md", "# 另一个 \n\n同名之二\n");
    write_note(root, ".obsidian/x.md", "# 不应索引\n");
    write_note(root, ".knowlpad/y.md", "# 不应索引\n");
    write_note(root, "note.txt", "非 Markdown\n");
    dir
}

fn count(pool: &DbPool, sql: &str) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(sql, [], |r| r.get(0))
            .map_err(|_| kp_domain::error::AppError::db("计数"))
    })
    .expect("计数查询")
}

fn counts(pool: &DbPool) -> Vec<i64> {
    vec![
        count(pool, "SELECT count(*) FROM file"),
        count(pool, "SELECT count(*) FROM note_fts"),
        count(pool, "SELECT count(*) FROM heading"),
        count(pool, "SELECT count(*) FROM block_id"),
        count(pool, "SELECT count(*) FROM link"),
        count(pool, "SELECT count(*) FROM tag"),
        count(pool, "SELECT count(*) FROM file_tag"),
    ]
}

#[test]
fn full_index_writes_all_entity_tables() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    let outcome = full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    assert_eq!(
        outcome.indexed, 5,
        "四篇笔记 + 一个附件（PR-6：附件也要进文件树）"
    );
    let c = counts(&pool);
    assert_eq!(c[0], 5, "file 行数（四篇笔记 + note.txt 附件）");
    assert_eq!(c[1], 4, "note_fts 只对笔记建行");
    assert!(c[2] >= 4, "标题应入库：{c:?}");
    assert_eq!(c[3], 1, "一个块 ID");
    assert_eq!(c[4], 4, "四条链接（b/missing/c/别名）");
    // 标签共 3 个：项目/甲（frontmatter，含祖先 项目）+ 标签一；file_tag 与展开条目一一对应
    assert_eq!(c[5], 3, "标签含层级展开：{c:?}");
    assert_eq!(c[6], 3, "文件-标签关联：{c:?}");
}

#[test]
fn scan_skips_hidden_dirs_and_tmp_but_keeps_attachments() {
    let dir = setup_vault();
    write_note(dir.path(), ".kp-tmp-abc.md", "临时文件\n");
    let (entries, _) = scan_vault(dir.path()).expect("遍历");
    let paths: Vec<&str> = entries.iter().map(|e| e.rel_path.as_str()).collect();
    assert_eq!(paths.len(), 5, "四篇笔记 + note.txt（附件）：{paths:?}");
    assert!(!paths
        .iter()
        .any(|p| p.contains(".obsidian") || p.contains(".knowlpad")));
    assert!(
        paths.iter().any(|p| p.ends_with(".txt")),
        "PR-6：非 Markdown 要进索引"
    );
    assert!(!paths.iter().any(|p| p.contains(".kp-tmp-")));
    assert!(!paths.iter().any(|p| p.contains(".kp-tmp-")));
}

#[test]
fn oversize_note_is_skipped_with_warning() {
    let dir = setup_vault();
    let big = "x".repeat((MAX_NOTE_BYTES + 1) as usize);
    write_note(dir.path(), "big.md", &big);
    let (entries, warnings) = scan_vault(dir.path()).expect("遍历");
    assert!(
        !entries.iter().any(|e| e.rel_path == "big.md"),
        "超 5MB 应跳过"
    );
    assert!(
        warnings.iter().any(|w| w.contains("skip-oversize")),
        "应记警告"
    );
}

/// **DEBT-32 / SEC-03 的端到端判据**：单文件解析超时 ⇒ **跳过该文件 + 记 `skip-timeout:` 警告**，
/// 且**一行都不写**（"不留半成品"）。
///
/// 用零超时打中这条分支是确定的：超时的**后果**（跳过 / 警告 / 零写入）与"等了多久"无关；
/// 真的等 10 秒的用例不会有人跑。注入点见 `full_index_with_timeout`。
#[test]
fn timed_out_file_is_skipped_without_partial_rows() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");

    // ① 生产默认超时（10s）⇒ 照旧全部写入，且没有超时警告
    let ok = full_index(&pool, dir.path(), |_, _| {}).expect("首次索引");
    assert_eq!(ok.indexed, 5, "正常路径行为不得改变");
    assert!(
        ok.warnings.is_empty(),
        "正常路径不该有警告：{:?}",
        ok.warnings
    );
    let before = counts(&pool);
    assert_eq!(before[0], 5, "file 行数（四篇笔记 + 一个附件）");

    // ② 同一批文件零超时重跑（Force）：四篇笔记全部超时 ⇒ 不计入 indexed、也**没有任何行被改动**
    let timed = full_index_with_timeout(
        &pool,
        dir.path(),
        |_, _| {},
        IndexMode::Force,
        || false,
        Duration::ZERO,
    )
    .expect("零超时索引");
    assert_eq!(
        timed.indexed, 1,
        "只有不解析的附件会写入；四篇笔记必须被跳过"
    );
    assert_eq!(
        timed.warnings.len(),
        4,
        "四篇笔记各一条警告：{:?}",
        timed.warnings
    );
    assert!(
        timed
            .warnings
            .iter()
            .all(|w| w.starts_with("skip-timeout:")),
        "警告必须带可诊断前缀（与 skip-oversize: 同口径）：{:?}",
        timed.warnings
    );
    assert_eq!(
        counts(&pool),
        before,
        "超时不得改动任何一行：旧行必须保留（而不是先删后失败）"
    );

    // ③ 空库 + 零超时：除了附件那条 file 行，不该有任何派生行（半成品的定义）
    let dir2 = setup_vault();
    let pool2 = open(dir2.path()).expect("建索引库");
    let fresh = full_index_with_timeout(
        &pool2,
        dir2.path(),
        |_, _| {},
        IndexMode::Force,
        || false,
        Duration::ZERO,
    )
    .expect("零超时索引");
    assert_eq!(fresh.indexed, 1, "只有附件（不解析）会写入");
    assert_eq!(
        counts(&pool2),
        vec![1, 0, 0, 0, 0, 0, 0],
        "超时后不得留下任何派生行（file / note_fts / heading / block_id / link / tag / file_tag）"
    );
}

/// 按 `norm` 统计 `file_tag` 行数（判据用：内容变了 ⇒ 旧标签行必须消失、新标签行必须出现）。
fn tag_rows(pool: &DbPool, norm: &str) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT count(*) FROM file_tag ft JOIN tag t ON t.id = ft.tag_id WHERE t.norm = ?1",
            [norm],
            |r| r.get(0),
        )
        .map_err(|e| kp_domain::error::AppError::db_with("统计标签行", &e))
    })
    .expect("统计标签行")
}

/// **DEBT-35 的回归（反例）**：内容变了，但 **mtime 与大小都没变** ⇒ 必须重新索引。
///
/// 构造方式（让下一个人能复现）：等长的两段文本（用例自己断言 `len` 相等），改写内容后用
/// `std::fs::File::set_modified` 把 mtime **改回原值**（零新依赖；`set_modified` 自 Rust 1.75 稳定）。
/// 这正是 DEBT-35 描述的"脚本按固定时间戳批量改写 / 等长替换"场景。
#[test]
fn content_change_with_same_mtime_and_size_is_reindexed() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let old = "#旧标签 甲\n";
    let new = "#新标签 乙\n";
    assert_eq!(
        old.len(),
        new.len(),
        "构造要求：等长替换（否则测的是 size 变化）"
    );
    write_note(root, "a.md", old);
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("首次索引");
    assert_eq!(tag_rows(&pool, "旧标签"), 1, "旧内容应先被索引");

    let path = root.join("a.md");
    let stamp = std::fs::metadata(&path)
        .expect("元信息")
        .modified()
        .expect("mtime");
    std::fs::write(&path, new).expect("改写内容");
    std::fs::File::options()
        .write(true)
        .open(&path)
        .expect("打开文件")
        .set_modified(stamp)
        .expect("回写 mtime");
    let meta = std::fs::metadata(&path).expect("元信息");
    assert_eq!(meta.len(), old.len() as u64, "构造前提：大小未变");
    assert_eq!(
        meta.modified().expect("mtime"),
        stamp,
        "构造前提：mtime 未变"
    );

    let outcome =
        full_index_cancellable(&pool, root, |_, _| {}, IndexMode::SkipUnchanged, || false)
            .expect("增量索引");
    assert_eq!(
        outcome.indexed, 1,
        "内容变了就必须重索引 —— 哪怕 mtime 与大小都没变（DEBT-35 的缺口正是这里）"
    );
    assert_eq!(tag_rows(&pool, "新标签"), 1, "新内容必须已进索引");
    assert_eq!(tag_rows(&pool, "旧标签"), 0, "旧内容的行必须被替换掉");
}

/// **P0 回归的端到端判据（真机口径：真实临时 Vault + 生产入口）**。
///
/// 现场症状：打开含"病态 wikilink 笔记"的 Vault 时索引**一直停在「索引中」**。
/// 这里用**生产入口** `full_index_cancellable`（超时固定 10 s）索引一份真实夹具（`tempfile` ⇒ %TEMP%），
/// 断言：① 在预算内结束；② 病态那篇**被正常索引**（修复后它已经解析得完，不是"跳过"）；
/// ③ 没有 `skip-timeout:` 警告；④ 5 万条链接真的落库了。
#[test]
fn pathological_note_is_indexed_within_budget() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    write_note(root, "normal.md", "# 正常\n[[a]]\n");
    // 与所有者夹具同量级：≈1.25 MB、5 万条 wikilink（修复前这一篇要烧约 7 分钟 CPU）
    let big = "[[目标/链接]] 正文\n".repeat(50_000);
    assert!(big.len() >= 1_000_000, "构造要求：≥1 MB");
    write_note(root, "pathological.md", &big);
    let pool = open(root).expect("建索引库");

    let t = std::time::Instant::now();
    let outcome = full_index_cancellable(&pool, root, |_, _| {}, IndexMode::Force, || false)
        .expect("全量索引");
    let elapsed = t.elapsed();
    assert_eq!(
        outcome.indexed, 2,
        "两篇都必须被索引（病态那篇不该再被跳过）；警告：{:?}",
        outcome.warnings
    );
    assert!(
        outcome.warnings.is_empty(),
        "不该有 skip-timeout：{:?}",
        outcome.warnings
    );
    // 预算说明：本机实测 ~1.7 s，故本地用 10 s；共享 CI runner（Windows 2 vCPU）
    // 实测 16.6 s（同一提交、同一夹具），因此仅在 CI 环境放宽到 40 s。
    // 本用例的契约是「**必须有限、绝不无限**」（DEBT-32 / DEBT-42 的现场症状是永远不结束），
    // 10 s 只是本机余量，不是产品 NFR；放宽只作用于 CI，且会把实际预算打印出来。
    let budget_secs: u64 = if std::env::var_os("CI").is_some() {
        40
    } else {
        10
    };
    assert!(
        elapsed < std::time::Duration::from_secs(budget_secs),
        "索引必须在 {budget_secs} s 预算内结束（CI 环境自动放宽；契约是「必须有限」），实测 {elapsed:?}"
    );
    let links: i64 = pool
        .with_reader(|conn| {
            conn.query_row("SELECT count(*) FROM link", [], |r| r.get(0))
                .map_err(|e| kp_domain::error::AppError::db_with("统计链接", &e))
        })
        .expect("统计链接");
    assert_eq!(links, 50_001, "5 万条病态链接 + normal.md 的 1 条");
    println!("P0 pathological index elapsed_ms={}", elapsed.as_millis());
}

/// **DEBT-35 的回归（正例）**：三者都没变 ⇒ 仍然跳过（别把优化改没了）。
#[test]
fn second_pass_skips_everything_unchanged() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    let first = full_index(&pool, dir.path(), |_, _| {}).expect("首次索引");
    assert_eq!(first.indexed, 5, "四篇笔记 + 一个附件");
    let second = full_index_cancellable(
        &pool,
        dir.path(),
        |_, _| {},
        IndexMode::SkipUnchanged,
        || false,
    )
    .expect("增量索引");
    assert_eq!(
        second.indexed, 0,
        "mtime / 大小 / 指纹都没变 ⇒ 一个都不该重写"
    );
}

/// **刻意的边界（不是遗漏）**：附件仍只比 `mtime + 大小`。
///
/// 依据：只有**笔记的内容**会进索引（附件只登记元信息），而指纹只能读盘才算得出来 ——
/// 让附件也比指纹，等于每次增量都把整个 Vault 的二进制读一遍，却换不来任何正确性。
#[test]
fn attachment_skip_still_uses_mtime_and_size_only() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    write_note(root, "x.txt", "AAAA");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("首次索引");
    let path = root.join("x.txt");
    let stamp = std::fs::metadata(&path)
        .expect("元信息")
        .modified()
        .expect("mtime");
    std::fs::write(&path, "BBBB").expect("等长改写");
    std::fs::File::options()
        .write(true)
        .open(&path)
        .expect("打开文件")
        .set_modified(stamp)
        .expect("回写 mtime");
    let outcome =
        full_index_cancellable(&pool, root, |_, _| {}, IndexMode::SkipUnchanged, || false)
            .expect("增量索引");
    assert_eq!(
        outcome.indexed, 0,
        "附件按 mtime + 大小跳过（它的内容不进索引）"
    );
}

#[test]
fn reindex_is_idempotent() {
    // AC-REL-03 的核心：重复索引不得产生重复行
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("第一次");
    let first = counts(&pool);
    full_index(&pool, dir.path(), |_, _| {}).expect("第二次");
    let second = counts(&pool);
    assert_eq!(first, second, "两次索引的实体计数必须一致");
}

#[test]
fn updated_content_replaces_old_rows() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("第一次");
    let before = count(&pool, "SELECT count(*) FROM heading");
    write_note(dir.path(), "b.md", "# 标题乙\n\n# 新增标题\n\n指向 [[a]]\n");
    full_index(&pool, dir.path(), |_, _| {}).expect("第二次");
    let after = count(&pool, "SELECT count(*) FROM heading");
    assert_eq!(
        after,
        before + 1,
        "改后的标题数应 +1（旧行被清掉，不是累加）"
    );
}

#[test]
fn fts_query_finds_chinese_content_through_the_engine() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    let expr = kp_domain::search::build_match_expr("段落内容", kp_domain::search::MatchMode::All)
        .expect("构造 MATCH");
    let hits: i64 = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT count(*) FROM note_fts WHERE note_fts MATCH ?1",
                rusqlite::params![expr],
                |r| r.get(0),
            )
            .map_err(|_| kp_domain::error::AppError::db("FTS 查询"))
        })
        .expect("FTS 查询");
    assert!(hits >= 1, "索引后应能按中文检索到（expr = {expr}）");
}

#[test]
fn link_resolution_sets_resolved_dangling_and_ambiguous() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    let status = |target: &str| -> String {
        pool.with_reader(|conn| {
            conn.query_row(
                "SELECT status FROM link WHERE target_ref = ?1",
                rusqlite::params![target],
                |r| r.get(0),
            )
            .map_err(|_| kp_domain::error::AppError::db("读裁决"))
        })
        .expect("读裁决")
    };
    assert_eq!(status("b"), "resolved", "唯一同名 → resolved");
    assert_eq!(status("missing"), "dangling", "无候选 → dangling");
    assert_eq!(
        status("c"),
        "ambiguous",
        "两个同名 stem → ambiguous（不猜）"
    );
    assert_eq!(status("a"), "resolved", "别名/路径匹配到 a.md");
}

#[test]
fn tag_ref_count_is_recomputed() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    let refs = |norm: &str| -> i64 {
        pool.with_reader(|conn| {
            conn.query_row(
                "SELECT ref_count FROM tag WHERE norm = ?1",
                rusqlite::params![norm],
                |r| r.get(0),
            )
            .map_err(|_| kp_domain::error::AppError::db("读标签"))
        })
        .expect("读标签")
    };
    assert_eq!(refs("标签一"), 1);
    assert_eq!(refs("项目/甲"), 1, "frontmatter 层级标签自身");
    assert_eq!(refs("项目"), 1, "祖先层级也被引用一次");
}
/// PR-6：附件（非 Markdown）进索引但**不进全文索引**，kind 记为 attachment。
#[test]
fn attachment_is_indexed_without_full_text() {
    let dir = setup_vault();
    write_note(dir.path(), "图片.png", "not really a png");
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    let kind: String = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT kind FROM file WHERE rel_path = '图片.png'",
                [],
                |r| r.get(0),
            )
            .map_err(|_| kp_domain::error::AppError::db("读 kind"))
        })
        .expect("附件应已入库");
    assert_eq!(kind, "attachment");
    let fts: i64 = count(&pool, "SELECT count(*) FROM note_fts");
    let files: i64 = count(&pool, "SELECT count(*) FROM file");
    assert_eq!(files, 6, "四篇笔记 + note.txt + 图片.png");
    assert_eq!(fts, 4, "只有四篇 .md 进全文索引，附件不进");
}

/// **MD-WL-04 矩阵**：同目录优先 → 更浅路径优先 → 等深并列仍 ambiguous（不猜）。
#[test]
fn md_wl_04_disambiguation_prefers_same_dir_then_shallower_path() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    // 三个同名笔记，深度分别为 0 / 1 / 2
    write_note(root, "note.md", "# 根\n");
    write_note(root, "sub/note.md", "# 一层\n");
    write_note(root, "deep/x/note.md", "# 两层\n");
    // 三个不同目录的来源，各自指向 [[note]]
    write_note(root, "sub/src.md", "见 [[note]]\n");
    write_note(root, "deep/x/src.md", "见 [[note]]\n");
    write_note(root, "elsewhere/src.md", "见 [[note]]\n");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("全量索引");
    let judge_of = |src: &str| -> (String, Option<String>) {
        pool.with_reader(|conn| {
            conn.query_row(
                "SELECT l.status, d.rel_path FROM link l \
                 JOIN file f ON f.id = l.src_file_id \
                 LEFT JOIN file d ON d.id = l.dst_file_id \
                 WHERE f.rel_path = ?1 AND l.target_ref = 'note'",
                rusqlite::params![src],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .map_err(|_| kp_domain::error::AppError::db("读裁决"))
        })
        .expect("读裁决")
    };
    // ① 同目录优先：sub/src.md 应命中 sub/note.md（尽管根部的 note.md 更浅）
    let (st, dst) = judge_of("sub/src.md");
    assert_eq!(st, "resolved", "同目录候选应胜出");
    assert_eq!(dst.as_deref(), Some("sub/note.md"));
    // ② 同目录优先：deep/x/src.md 应命中 deep/x/note.md（尽管它最深）
    let (st, dst) = judge_of("deep/x/src.md");
    assert_eq!(st, "resolved", "同目录候选应胜出（即使它更深）");
    assert_eq!(dst.as_deref(), Some("deep/x/note.md"));
    // ③ 无同目录候选 → 取更浅者：elsewhere/ 的链接应命中根部的 note.md
    let (st, dst) = judge_of("elsewhere/src.md");
    assert_eq!(st, "resolved", "无同目录候选时应取路径更浅者");
    assert_eq!(dst.as_deref(), Some("note.md"));
    // ④ 等深并列 → 不猜（构造两个等深的同名笔记，来源在第三个目录）
    write_note(root, "p1/dup.md", "# 甲\n");
    write_note(root, "p2/dup.md", "# 乙\n");
    write_note(root, "p3/srcdup.md", "见 [[dup]]\n");
    full_index(&pool, root, |_, _| {}).expect("再次索引");
    let dup = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT l.status FROM link l JOIN file f ON f.id = l.src_file_id \
                 WHERE f.rel_path = 'p3/srcdup.md' AND l.target_ref = 'dup'",
                [],
                |r| r.get::<_, String>(0),
            )
            .map_err(|_| kp_domain::error::AppError::db("读裁决"))
        })
        .expect("读裁决");
    assert_eq!(dup, "ambiguous", "等深并列不得猜");
}

/// **标签写入的语义钉子**（2026-10-15 引入；2026-10-16 按裁定改为"两半"；2027-01-01 按 DEBT-59 / B2 修正 `is_leaf`）：
///
/// **display 首次写入者胜；is_leaf 0 胜（AND / MIN）；depth 最后一次写入者胜** —— 依据分开写清楚：
/// - `display` 由 **AC-TAG-03 / FR-TAG-09** 定为「**首次**出现的原文形式」⇒ 冲突时不覆盖；
/// - `is_leaf` 由 **AC-TAG-01** 定为「仅最末级为真」⇒ 只要**任一**出现/子孙表明它是祖先就**必须为 0**，
///   冲突时按 AND 取 0（不再"最后一次胜"—— 那会让后写的直接父标签把祖先 0 覆写回 1，B2 / DEBT-59）；
/// - `depth` 由 norm 的段数唯一决定，冲突时最后一次写入（同一 norm 恒等）。
///
/// 这条同时是**拒绝**「进程内缓存 norm→tag_id」的理由：缓存会让**结构字段**停在首次写入的形态
/// （例如 `work` 停在 `is_leaf = 1`），与最终层级不符 ⇒ 最终行不再逐字节一致。
///
/// 另覆盖：MD-TAG-03 的祖先展开、同一文件每次出现各留一行 `file_tag`。
#[test]
fn tag_write_semantics_display_first_wins_and_is_leaf_false_wins() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    // 索引顺序按 rel_path 升序：a.md 在前、b.md 在后。
    // display：**首次**（a.md 的 "Work"）胜；结构字段：**最后**（b.md 的层级）胜。
    write_note(root, "a.md", "#Work 与 #Work/子 出现两次 #Work\n");
    write_note(root, "b.md", "#work/子/孙\n");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("全量索引");

    let tag_row = |norm: &str| -> (String, i64) {
        pool.with_reader(|conn| {
            conn.query_row(
                "SELECT display, is_leaf FROM tag WHERE norm = ?1",
                rusqlite::params![norm],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .map_err(|e| kp_domain::error::AppError::db_with("读 tag", &e))
        })
        .unwrap_or_else(|e| panic!("读 tag({norm}) 失败：{e}"))
    };

    assert_eq!(
        tag_row("work").0,
        "Work",
        "display 由**首次**写入决定（a.md 的 #Work）—— AC-TAG-03 / FR-TAG-09 的原文要求"
    );
    assert_eq!(
        tag_row("work").1,
        0,
        "is_leaf 0 胜（AND）：a.md 的 #Work/子 与 b.md 的 #work/子/孙 都表明 work 是祖先、有后代 —— \
         AC-TAG-01；缓存首次的 1 会错，后写的直接父标签也不得把它翻回 1"
    );
    assert_eq!(
        tag_row("work/子").0,
        "Work/子",
        "祖先链的 display 同样取**首次**出现的大小写（a.md 的 #Work/子）"
    );
    assert_eq!(tag_row("work/子/孙").1, 1, "最末级 is_leaf = 1");

    // file_tag 逐次出现各一行：a.md = Work(1) + Work/子(2：自身+祖先) + Work(1) = 4；b.md = work/子/孙 展开 3 = 3
    assert_eq!(
        count(&pool, "SELECT count(*) FROM file_tag"),
        7,
        "每次出现都要各留一行 file_tag（MD-TAG-03 展开后）"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM tag"),
        3,
        "祖先链展开成独立行：work、work/子、work/子/孙"
    );
}

/// **chunk 批量写标签的语义补充**：同一批里同一个 norm 以不同大小写出现多次
/// ⇒ display 必须取**首次**出现的原文（AC-TAG-03 / FR-TAG-09），is_leaf 按 AND 合并（0 胜）；
/// 且 `file_tag` 的行数必须与收尾 `recount_tags` 得到的 `ref_count` 一致。
#[test]
fn chunk_tag_batch_keeps_first_display_and_ref_count() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    // 三篇都在同一个 BATCH_SIZE=200 的批内；a.md 自己就重复写了三种大小写。
    write_note(root, "a.md", "#Work 与 #work 与 #WORK\n");
    write_note(root, "b.md", "#wOrK 乙\n");
    write_note(root, "c.md", "#WORK/子\n");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("全量索引");

    let tag = |norm: &str| -> (String, i64, i64, i64) {
        pool.with_reader(|conn| {
            conn.query_row(
                "SELECT display, depth, is_leaf, ref_count FROM tag WHERE norm = ?1",
                rusqlite::params![norm],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|e| kp_domain::error::AppError::db_with("读 tag", &e))
        })
        .unwrap_or_else(|e| panic!("读 tag({norm}) 失败：{e}"))
    };
    let (display, depth, is_leaf, ref_count) = tag("work");
    assert_eq!(
        display, "Work",
        "display 必须是本 chunk 首次出现的原文（a.md 的 #Work）"
    );
    assert_eq!(depth, 1, "work 的层级由 norm 决定");
    assert_eq!(
        is_leaf, 0,
        "is_leaf 0 胜（AND）：c.md 的 #WORK/子 表明 work 是祖先，不能被 a.md 的叶子出现翻回 1"
    );
    let file_tag_rows = count(
        &pool,
        "SELECT count(*) FROM file_tag ft JOIN tag t ON t.id = ft.tag_id WHERE t.norm = 'work'",
    );
    assert_eq!(file_tag_rows, 5, "a.md 3 次 + b.md 1 次 + c.md 祖先行 1 次");
    assert_eq!(
        ref_count, file_tag_rows,
        "ref_count 必须与 file_tag 的实际行数一致"
    );
    assert_eq!(tag("work/子").0, "WORK/子", "祖先链 display 同样取首次");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM file_tag ft JOIN tag t ON t.id = ft.tag_id WHERE t.norm = 'work/子'"
        ),
        1
    );
    assert_eq!(tag("work/子").3, 1, "work/子 的 ref_count 应与行数一致");
}

/// **跨 chunk 的 is_leaf 仍按 AND 收紧（0 胜）**：第一批发 `#work`（叶子），第二批发 `#work/子`
/// 让 work 变成祖先。批量实现若只 upsert "未见过" 的 norm 而不更新已存在行的 is_leaf，
/// 这里会停在 1 —— 该用例把这条边界钉住（1→0 由写路径收紧；0→1 只能由收尾重算决定）。
#[test]
fn chunk_boundary_still_updates_seen_tag_structure() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    for i in 0..200 {
        write_note(root, &format!("f{i:03}.md"), "#work\n");
    }
    write_note(root, "z.md", "#work/子\n");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("全量索引");

    let (display, is_leaf, ref_count): (String, i64, i64) = pool
        .with_reader(|conn| {
            conn.query_row(
                "SELECT display, is_leaf, ref_count FROM tag WHERE norm = 'work'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|e| kp_domain::error::AppError::db_with("读 tag", &e))
        })
        .expect("读 work");
    assert_eq!(display, "work", "display 仍是首次出现的原文");
    assert_eq!(
        is_leaf, 0,
        "第二批的 #work/子 必须把已存在 work 的 is_leaf 从 1 收紧为 0（0 胜 / AND）"
    );
    assert_eq!(ref_count, 201, "work 有 200 次正文标签 + 1 次祖先行");
}

// ── B2 / DEBT-59：父标签被直接使用时 is_leaf 不得被覆写为 1 ─────────────────────────

/// 建临时 Vault（按给定文件写入）+ 全量索引。
fn indexed_vault(files: &[(&str, &str)]) -> (tempfile::TempDir, DbPool) {
    let dir = tempfile::tempdir().expect("临时目录");
    for (rel, content) in files {
        write_note(dir.path(), rel, content);
    }
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("全量索引");
    (dir, pool)
}

/// `tag.is_leaf` 的落库值（0/1）。
fn tag_is_leaf(pool: &DbPool, norm: &str) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT is_leaf FROM tag WHERE norm = ?1",
            rusqlite::params![norm],
            |r| r.get(0),
        )
        .map_err(|e| kp_domain::error::AppError::db_with("读 tag.is_leaf", &e))
    })
    .unwrap_or_else(|e| panic!("读 tag({norm}) 失败：{e}"))
}

/// 与 `tag_tree` 命令同一条链路建树（`load_tag_rows` + `build_tree`），断言 `parent` 是分支（is_leaf=false）、
/// `child` 挂在 `parent` 之下，且 `child` 的树节点 is_leaf 与 `child_is_leaf` 一致 —— 即树/查询确实能看见「分支」。
fn assert_tree_branch(pool: &DbPool, parent: &str, child: &str, child_is_leaf: bool) {
    fn find<'a>(
        nodes: &'a [kp_domain::tag_tree::TagNode],
        norm: &str,
    ) -> Option<&'a kp_domain::tag_tree::TagNode> {
        nodes.iter().find_map(|n| {
            if n.norm == norm {
                Some(n)
            } else {
                find(&n.children, norm)
            }
        })
    }
    let rows = crate::storage::tag_query::load_tag_rows(pool).expect("读标签行");
    let tree = kp_domain::tag_tree::build_tree(&rows);
    let p = find(&tree, parent).unwrap_or_else(|| panic!("树里缺少父标签 {parent}"));
    let c = find(&tree, child).unwrap_or_else(|| panic!("树里缺少子标签 {child}"));
    assert!(
        !p.is_leaf,
        "树节点 {parent} 必须 is_leaf=false（有子标签 ⇒ 分支）"
    );
    assert_eq!(
        c.is_leaf, child_is_leaf,
        "树节点 {child} 的 is_leaf 必须为 {child_is_leaf}"
    );
    assert!(
        p.children.iter().any(|n| n.norm == child),
        "树里 {child} 必须挂在 {parent} 之下"
    );
}

/// **B2 / DEBT-59（a）先子后父**：`a_child.md` 的 `#项目/alpha` 先索引，`b_parent.md` 的 `#项目` 后索引。
///
/// 旧语义「结构字段最后一次胜」会把 `项目` 覆写回 `is_leaf=1`，树缺「分支」徽标（违 AC-TAG-01）；
/// 新语义按 AND / `MIN`（0 胜）合并：父标签恒为分支，子标签为叶子。
#[test]
fn b2_parent_stays_branch_when_child_file_is_indexed_first() {
    let (_dir, pool) = indexed_vault(&[
        ("a_child.md", "#项目/alpha\n"),
        ("b_parent.md", "#项目 直接使用\n"),
    ]);
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        0,
        "先子后父：父标签必须仍是分支"
    );
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), 1, "子标签仍是叶子");
    assert_tree_branch(&pool, "项目", "项目/alpha", true);
}

/// **B2 / DEBT-59（b）先父后子**：`a_parent.md` 的 `#项目` 先索引，`b_child.md` 的 `#项目/alpha` 后索引。
#[test]
fn b2_parent_stays_branch_when_parent_file_is_indexed_first() {
    let (_dir, pool) = indexed_vault(&[
        ("a_parent.md", "#项目 直接使用\n"),
        ("b_child.md", "#项目/alpha\n"),
    ]);
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        0,
        "先父后子：父标签被直接使用后再出现子标签，必须成为分支"
    );
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), 1, "子标签仍是叶子");
    assert_tree_branch(&pool, "项目", "项目/alpha", true);
}

/// **B2 / DEBT-59（c）同一文件 / 同一 chunk 内同时出现**：同一篇里「先子后父」与「先父后子」两种写法都覆盖，
/// 且两棵标签树都落在同一个 chunk（这里只有 1 篇文件）。
#[test]
fn b2_parent_stays_branch_when_parent_and_child_share_one_file() {
    let (_dir, pool) = indexed_vault(&[(
        "a.md",
        "#项目/alpha 先子后父 #项目\n#标签父 先父后子 #标签父/子\n",
    )]);
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        0,
        "同一文件先子后父：父标签是分支"
    );
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), 1);
    assert_tree_branch(&pool, "项目", "项目/alpha", true);
    assert_eq!(
        tag_is_leaf(&pool, "标签父"),
        0,
        "同一文件先父后子：父标签是分支"
    );
    assert_eq!(tag_is_leaf(&pool, "标签父/子"), 1);
    assert_tree_branch(&pool, "标签父", "标签父/子", true);
}

/// **B2 / DEBT-59 任一子孙**：直接写 `#项目` + 更深的 `#项目/alpha/前端` ⇒ 祖先链上的 `项目` 与 `项目/alpha`
/// 都必须保持分支（is_leaf=0），只有最末级 `项目/alpha/前端` 是叶子。
#[test]
fn b2_direct_parent_with_deep_descendant_stays_branch() {
    let (_dir, pool) = indexed_vault(&[
        ("a_deep.md", "#项目/alpha/前端\n"),
        ("z_parent.md", "#项目\n"),
    ]);
    assert_eq!(tag_is_leaf(&pool, "项目"), 0, "有孙辈的祖先也是分支");
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), 0, "中间层是分支");
    assert_eq!(tag_is_leaf(&pool, "项目/alpha/前端"), 1, "最末级为叶子");
    assert_tree_branch(&pool, "项目", "项目/alpha", false);
    assert_tree_branch(&pool, "项目/alpha", "项目/alpha/前端", true);
}

/// **B2 / DEBT-59 重算的 `LIKE` 陷阱**：标签允许 `_`，而 `_` 在 `LIKE` 里是单字符通配符。
/// `a_b` 与 `axb/子` 并存时 `a_b` 没有任何后代，必须仍是叶子 —— `LIKE 'a_b/%'` 会误配 `axb/子`。
/// `recount_tag_is_leaf` 用 `substr` / `length` 做精确前缀比较，本用例把这条边界钉住。
#[test]
fn b2_is_leaf_recount_does_not_treat_underscore_as_like_wildcard() {
    let (_dir, pool) = indexed_vault(&[("a.md", "#axb/子\n#a_b\n")]);
    assert_eq!(
        tag_is_leaf(&pool, "a_b"),
        1,
        "`_` 不是通配符：a_b 没有 `a_b/...` 后代，必须仍是叶子"
    );
    assert_eq!(tag_is_leaf(&pool, "axb"), 0, "axb 有子标签 axb/子");
    assert_eq!(tag_is_leaf(&pool, "axb/子"), 1, "axb/子 是叶子");
    // 真正的 `a_b` 后代出现时，`a_b` 才应是分支（证明上面的 1 不是把 a_b 当成了别的标签）。
    let (_dir2, pool2) = indexed_vault(&[("a.md", "#a_b/子\n")]);
    assert_eq!(tag_is_leaf(&pool2, "a_b"), 0, "a_b/子 是 a_b 的严格后代");
    assert_eq!(tag_is_leaf(&pool2, "a_b/子"), 1);
}

/// **D-41：重建收尾清理孤儿 tag 行**（没有任何 `file_tag` 引用的 `tag` 行）。
///
/// 依据两条：AC-TAG-02 末句「`#old` 若无其他子孙则从标签表中消失」＋ AC-REL-03 的"重建与一次性索引逐表一致"
/// （孤儿行会让两者不同 ⇒ 属正确性缺陷）。修法是最小改法：重建收尾一条 DELETE，只在**未取消**的全量重建末尾执行。
#[test]
fn rebuild_purges_orphan_tag_rows() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    write_note(root, "a.md", "#old 甲\n#keep 乙\n");
    let pool = open(root).expect("建索引库");
    full_index(&pool, root, |_, _| {}).expect("首次索引");
    assert_eq!(
        count(&pool, "SELECT count(*) FROM tag WHERE norm = 'old'"),
        1
    );

    // 模拟"外部把标签删掉"（用别的工具改文件），然后重建
    write_note(root, "a.md", "没有标签了\n");
    full_index(&pool, root, |_, _| {}).expect("重建");
    assert_eq!(
        count(&pool, "SELECT count(*) FROM tag WHERE norm = 'old'"),
        0,
        "孤儿标签行必须被清理（否则 tag_tree 会列出点进去为空的幽灵标签）"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM tag WHERE norm = 'keep'"),
        0,
        "两个标签都没有引用了"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM file_tag"),
        0,
        "引用行同样清空"
    );
}

/// 2026-12-16 性能修复的语义回归：
/// ① link/file_tag 超过多行 INSERT 批大小（120/150）仍逐行落库、裁决正确；
/// ② 空库 Force 批量索引收尾恢复被延后的二级索引；
/// ③ 全量索引后 wal_autocheckpoint 恢复为 1000（批量期间临时置 0）。
#[test]
fn bulk_batches_restore_indexes_and_wal_policy() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let mut body = String::from("# 批量样本\n\n");
    for i in 0..200 {
        body.push_str(&format!("[[目标{i}]] #标签/{} 第 {i} 行\n", i % 10));
    }
    write_note(root, "bulk.md", &body);
    write_note(root, "目标0.md", "# 目标0\n");
    let pool = open(root).expect("建索引库");
    let outcome = full_index(&pool, root, |_, _| {}).expect("全量索引");
    assert_eq!(outcome.indexed, 2);
    assert_eq!(
        count(&pool, "SELECT count(*) FROM link"),
        200,
        "200 条链接全落库"
    );
    let file_tags = count(&pool, "SELECT count(*) FROM file_tag");
    assert!(file_tags >= 200, "file_tag 应覆盖全部标签出现：{file_tags}");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM link WHERE status = 'resolved' AND dst_file_id IS NOT NULL",
        ),
        1,
        "只有 [[目标0]] 能解析，其余保持 dangling"
    );
    let restored: i64 = pool
        .with_writer(|conn| {
            conn.query_row("PRAGMA wal_autocheckpoint", [], |row| row.get(0))
                .map_err(|_| kp_domain::error::AppError::db("读 wal_autocheckpoint"))
        })
        .expect("读 PRAGMA");
    assert_eq!(restored, 1000, "批量索引后必须恢复自动 checkpoint 设置");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM sqlite_master WHERE type='index' AND name IN \
             ('idx_link_src','idx_link_dst','idx_link_status','idx_filetag_file')",
        ),
        4,
        "空库批量索引收尾必须恢复被延后的二级索引"
    );
}

#[test]
fn cancelled_full_index_restores_wal_autocheckpoint() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    let outcome = full_index_cancellable(&pool, dir.path(), |_, _| {}, IndexMode::Force, || true)
        .expect("可取消全量索引");
    assert!(outcome.cancelled, "第一批前取消应直接返回");
    let restored: i64 = pool
        .with_writer(|conn| {
            conn.query_row("PRAGMA wal_autocheckpoint", [], |row| row.get(0))
                .map_err(|_| kp_domain::error::AppError::db("读 wal_autocheckpoint"))
        })
        .expect("读 PRAGMA");
    assert_eq!(restored, 1000, "取消路径也必须恢复自动 checkpoint 设置");
}
