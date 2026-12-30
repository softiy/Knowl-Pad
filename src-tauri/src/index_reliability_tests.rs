//! 可靠性硬指标：**AC-REL-03**（重建后逐项一致）与 **DEBT-04**（裁决的规模实测）。

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use rusqlite::params;

use crate::commands::search::{PageArg, SearchFulltextArgs, SearchOptions};
use crate::commands::search_index::search_fulltext_impl;
use crate::index_engine::full_index;
use crate::state::AppState;
use crate::storage::index::open;
use crate::storage::pool::DbPool;
use kp_domain::error::AppError;

/// **重负载用例的串行闸**（审计 T-20）。
///
/// 本文件里的 DEBT-04 用例会灌 10 万行；而 `index_watch_tests::ac_link_02_incremental_resolve_scales`
/// 带一个 **2 秒**的墙钟预算（AC-LINK-02 的申报口径，写在 M4 收尾里）。两者在**同一个测试二进制内
/// 并行**执行 → 低配 runner 上灌库会抢占磁盘与 CPU，让 2000 条增量裁决偶发超 2 秒。
///
/// 修法是**串行化**而不是放宽口径：那个预算是"用户在 2000 篇规模下应得的响应"，不该因为
/// 测试自身的并行而变松。用进程内互斥实现，不引入新依赖，也不改变任何断言语义。
pub(crate) static HEAVY_SCALE_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn write_note(root: &Path, rel: &str, content: &str) {
    let p = root.join(rel);
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).expect("建目录");
    }
    fs::write(p, content).expect("写笔记");
}

/// 内容覆盖：frontmatter（含标签与别名）、标题、块 ID、链接（含嵌入与**歧义目标**）、
/// 层级标签、代码块（用 ~~~ 围栏）。
///
/// 歧义目标（`a/同名.md` 与 `b/同名.md`，被 `链接.md` 的 `[[同名]]` 指向）是 AC-REL-03 复核
/// （P1-05）特意加进来的：旧夹具里没有 ambiguous 链接，`link.ambiguous_candidates` 即使不在快照里
/// 也测不出来。
fn setup_vault() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let jia = [
        "---",
        "tags: [项目/甲, 读书]",
        "aliases: [甲别名]",
        "---",
        "# 一级标题",
        "",
        "正文 [[乙]] [[丙]] ![[图片.png]] 索引",
        "",
        "## 二级 **加粗**",
        "",
        "#标签一 #项目/乙",
        "",
        "段落一 ^blk-a",
        "",
        "索引 第二处索引",
        "",
        "~~~",
        "#代码里的标签",
        "[[不应解析]]",
        "~~~",
        "",
    ]
    .join("\n");
    write_note(root, "甲.md", &jia);
    write_note(
        root,
        "乙.md",
        "# 乙标题\n\n回到 [[甲#一级标题]] 与 [[甲|别名引用]] 索引\n",
    );
    write_note(root, "子/丙.md", "标题\n===\n\n内容 ^blk-c 索引\n");
    write_note(
        root,
        "链接.md",
        "# 链接\n\n[[同名]] 与 [[甲]] 索引\n\n#标签一\n",
    );
    write_note(root, "a/同名.md", "# 同名 A\n\n索引\n");
    write_note(root, "b/同名.md", "# 同名 B\n\n索引\n");
    dir
}

fn count(pool: &DbPool, sql: &str) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(sql, [], |r| r.get(0))
            .map_err(|_| AppError::db("计数"))
    })
    .expect("计数")
}

/// 在 [`setup_vault`] 上追加一篇会被 `链接.md` 指向、随后可移入回收站的笔记 `待删.md`。
fn setup_vault_with_trash_candidate() -> tempfile::TempDir {
    let dir = setup_vault();
    let root = dir.path();
    write_note(root, "待删.md", "# 待删\n\n待删 索引\n");
    let link_path = root.join("链接.md");
    let mut content = fs::read_to_string(&link_path).expect("读 链接.md");
    content.push_str("\n[[待删]]\n");
    fs::write(&link_path, content).expect("追加 待删 链接");
    dir
}

/// 真实回收站状态：实体移入 `.knowlpad/trash/2026-12/`，manifest 追加 intent+commit，
/// 并放入一个覆盖前备份文件（FR-SIG-04 警示计数里的另一类待删除数据）。
fn trash_pending_note(root: &Path) {
    let rel = "待删.md";
    let trash_rel = ".knowlpad/trash/2026-12/待删.md";
    fs::create_dir_all(root.join(".knowlpad/trash/2026-12")).expect("建回收站目录");
    fs::rename(root.join(rel), root.join(trash_rel)).expect("移入回收站");
    let rec = kp_domain::trash_manifest::TrashRecord {
        id: "p1-05-trash-1".into(),
        original_rel_path: rel.into(),
        is_dir: false,
        deleted_at_ms: 1,
        trash_rel_path: trash_rel.into(),
        batch: false,
    };
    kp_domain::trash_manifest::append_intent(root, &rec).expect("manifest intent");
    kp_domain::trash_manifest::append_commit(root, &rec.id).expect("manifest commit");
    let backup = root.join(".knowlpad/backup/conflict-1");
    fs::create_dir_all(&backup).expect("建备份目录");
    fs::write(backup.join("旧笔记.md"), "覆盖前备份").expect("写备份文件");
}

/// 全部实体的规范化快照（排序确定，可逐字符比对）。
///
/// 字段审计（P1-05）：逐表覆盖 `file` / `heading` / `block_id` / `link` / `tag` / `file_tag` /
/// `file_alias` / `note_fts` 的全部**语义**字段——包括 2026-12-18 新增的
/// `link.ambiguous_candidates` 与 `file_tag.source/explicit`。排除项及理由：
///  · 各表自增 `id` 不是可从 Markdown 重建的语义数据：增量删除（如移入回收站）会留下 id 空洞，
///    整库重建后 id 会重新稠密分配，逐 id 比对会把「语义一致」误判为不一致；
///  · `file.indexed_at`、`meta.built_at`（墙钟）与 `quick_open_generation`（代次）随重建时刻变化；
///  · `meta` 的确定性键（签名/版本/Vault 根）由 [`meta_snapshot`] 单独比对。
/// `ambiguous_candidates` 按列原样纳入（夹具里候选是最先排序的 `a/同名.md`、`b/同名.md`，
/// 重建前后候选 id 与升序 rel_path 一一对应）。
fn snapshot(pool: &DbPool) -> String {
    let queries: [&str; 8] = [
        "SELECT rel_path, name, stem, ext, kind, size_bytes, mtime_ms, content_hash, deleted FROM file ORDER BY rel_path",
        "SELECT f.rel_path, h.level, h.text, h.anchor, h.line, h.sort_order FROM heading h JOIN file f ON f.id = h.file_id ORDER BY f.rel_path, h.sort_order",
        "SELECT f.rel_path, b.bid, b.line_start, b.line_end FROM block_id b JOIN file f ON f.id = b.file_id ORDER BY f.rel_path, b.bid",
        "SELECT s.rel_path, d.rel_path, l.target_ref, l.anchor, l.alias, l.link_kind, l.status, l.ambiguous_candidates, l.line, l.col FROM link l JOIN file s ON s.id = l.src_file_id LEFT JOIN file d ON d.id = l.dst_file_id ORDER BY s.rel_path, l.line, l.col, l.target_ref",
        "SELECT norm, display, depth, is_leaf, ref_count FROM tag ORDER BY norm",
        "SELECT f.rel_path, t.norm, ft.line, ft.col, ft.source, ft.explicit FROM file_tag ft JOIN file f ON f.id = ft.file_id JOIN tag t ON t.id = ft.tag_id ORDER BY f.rel_path, t.norm, ft.line",
        "SELECT f.rel_path, fa.alias FROM file_alias fa JOIN file f ON f.id = fa.file_id ORDER BY f.rel_path, fa.alias",
        // AC-REL-03：全文索引也要进快照（独立审查指出此前只比了 7 张实体表）
        "SELECT f.rel_path, n.plain_text FROM note_fts n JOIN file f ON f.id = n.rowid ORDER BY f.rel_path",
    ];
    pool.with_reader(|conn| {
        let mut out = String::new();
        for sql in queries {
            let mut stmt = conn.prepare(sql).map_err(|_| AppError::db("快照"))?;
            let mut rows = stmt.query([]).map_err(|_| AppError::db("快照"))?;
            while let Some(row) = rows.next().map_err(|_| AppError::db("快照"))? {
                for i in 0..row.as_ref().column_count() {
                    let v = row
                        .get::<_, rusqlite::types::Value>(i)
                        .map_err(|_| AppError::db("快照取值"))?;
                    out.push_str(&format!("{v:?}|"));
                }
                out.push('\n');
            }
            out.push_str("---\n");
        }
        Ok(out)
    })
    .expect("快照")
}

/// `meta` 里可从 Markdown/签名重建的确定性键（排除 `built_at` 墙钟、`quick_open_generation`
/// 代次与瞬时的 `rebuild_in_progress`）。只在整库重开（`.knowlpad` 删除后 `open()`）的场景比对。
fn meta_snapshot(pool: &DbPool) -> String {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT key, value FROM meta WHERE key IN \
                 ('schema_version', 'index_signature', 'vault_root', 'parser_version') ORDER BY key",
            )
            .map_err(|_| AppError::db("快照 meta"))?;
        let mut rows = stmt.query([]).map_err(|_| AppError::db("快照 meta"))?;
        let mut out = String::new();
        while let Some(row) = rows.next().map_err(|_| AppError::db("快照 meta"))? {
            let key: String = row.get(0).map_err(|_| AppError::db("快照 meta 键"))?;
            let value: String = row.get(1).map_err(|_| AppError::db("快照 meta 值"))?;
            out.push_str(&format!("{key}={value}\n"));
        }
        Ok(out)
    })
    .expect("快照 meta")
}

/// 读出夹具里 `[[同名]]` 的歧义候选列，证明快照确实覆盖了 `ambiguous_candidates`。
fn ambiguous_candidates(pool: &DbPool) -> Vec<String> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare("SELECT ambiguous_candidates FROM link WHERE target_ref = '同名' AND status = 'ambiguous'")
            .map_err(|_| AppError::db("读歧义候选"))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|_| AppError::db("读歧义候选"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|_| AppError::db("读歧义候选值"))?);
        }
        Ok(out)
    })
    .expect("读歧义候选")
}

fn state_for(root: &Path, pool: &Arc<DbPool>) -> AppState {
    let state = AppState::new();
    state.set_root(Some(root.to_path_buf()));
    state.set_index_db(Some(pool.clone()));
    state
}

/// AC-REL-03 原文：「任意 100 个查询的搜索结果集完全相同」。
///
/// 这里构造 100 个**确定性的**查询（词 / OR / AND / 排除 / 短语 / path: / file: / tag: × 四种排序 ×
/// 两种匹配模式 × 不同片段上下文与条数上限）。每个查询都比对命令层 `search_fulltext_impl` 返回的
/// **完整 `SearchResultPage`**：`total`、每条结果的 `rel_path`/`name`/`mtime_ms`/`score`/`hit_count`、
/// 片段（行号/文本/高亮行/高亮区间）与**结果顺序**。旧用例只比 `SELECT count(*)`，无法发现
/// 「命中篇数相同但排序/片段/条目不同」的回归。
///
/// `SearchResultItem` 本身不含文件 id（IPC 形状如此）；实体 id 与 `link.ambiguous_candidates`
/// 中的文件 id 由 [`snapshot`] 逐表比对覆盖。
fn hundred_queries() -> Vec<SearchFulltextArgs> {
    const TERMS: [&str; 10] = [
        "索引",
        "标签一",
        "项目",
        "同名",
        "乙",
        "丙",
        "甲",
        "正文",
        "标题",
        "段落一",
    ];
    const SORTS: [&str; 4] = ["relevance", "mtime", "name", "path"];
    const PATH_FILTERS: [&str; 3] = ["path:a/", "path:b/", "path:子/"];
    const FILE_FILTERS: [&str; 3] = ["file:同名", "file:乙", "file:甲"];
    const TAG_FILTERS: [&str; 4] = ["tag:#标签一", "tag:#项目", "tag:#读书", "tag:#项目/乙"];
    (0..100)
        .map(|i| {
            let q = match i % 10 {
                0 => TERMS[i % TERMS.len()].to_string(),
                1 => format!(
                    "{} OR {}",
                    TERMS[i % TERMS.len()],
                    TERMS[(i + 3) % TERMS.len()]
                ),
                2 => format!(
                    "{} {}",
                    TERMS[i % TERMS.len()],
                    TERMS[(i + 1) % TERMS.len()]
                ),
                3 => format!(
                    "{} -{}",
                    TERMS[i % TERMS.len()],
                    TERMS[(i + 2) % TERMS.len()]
                ),
                4 => PATH_FILTERS[i % PATH_FILTERS.len()].to_string(),
                5 => FILE_FILTERS[i % FILE_FILTERS.len()].to_string(),
                6 => TAG_FILTERS[i % TAG_FILTERS.len()].to_string(),
                7 => format!("\"{}\"", TERMS[i % TERMS.len()]),
                8 => format!(
                    "{} {}",
                    TERMS[i % TERMS.len()],
                    PATH_FILTERS[i % PATH_FILTERS.len()]
                ),
                _ => format!(
                    "{} -{}",
                    TERMS[i % TERMS.len()],
                    TERMS[(i + 4) % TERMS.len()]
                ),
            };
            SearchFulltextArgs {
                query: q,
                options: SearchOptions {
                    match_mode: Some(if i % 2 == 0 { "all" } else { "any" }.to_string()),
                    sort: Some(SORTS[(i / 10) % SORTS.len()].to_string()),
                    context_lines: Some(i % 3),
                    max_snippets: Some(1 + i % 5),
                    record_history: Some(false),
                },
                page: PageArg {
                    offset: Some(0),
                    limit: Some(20),
                },
            }
        })
        .collect()
}

/// 用 JSON 值承载完整结果页：`SearchResultPage` 的 `search_view` 模块是 crate 私有，
/// 而序列化结果恰好就是 IPC 返回给前端的完整形状（camelCase 字段、条目、顺序、片段、score）。
fn run_hundred_queries(state: &AppState) -> Vec<serde_json::Value> {
    hundred_queries()
        .into_iter()
        .map(|args| {
            let query = args.query.clone();
            let page = search_fulltext_impl(state, args)
                .unwrap_or_else(|err| panic!("查询 {query:?} 失败：{err:?}"));
            serde_json::to_value(&page).expect("搜索结果必须可序列化（IPC 形状）")
        })
        .collect()
}

fn assert_pages_equal(before: &[serde_json::Value], after: &[serde_json::Value], context: &str) {
    let queries = hundred_queries();
    assert_eq!(before.len(), 100, "必须比对 100 个查询");
    assert_eq!(after.len(), before.len());
    for (i, (b, a)) in before.iter().zip(after.iter()).enumerate() {
        assert_eq!(
            b, a,
            "{context}：第 {i} 个查询的结果集必须完全一致（含顺序/score/片段）；query={:?}",
            queries[i].query
        );
    }
}

fn page_stats(pages: &[serde_json::Value]) -> (usize, usize, usize) {
    let hit_queries = pages
        .iter()
        .filter(|p| p["total"].as_i64().unwrap_or(0) > 0)
        .count();
    let items: usize = pages
        .iter()
        .map(|p| p["items"].as_array().map_or(0, |a| a.len()))
        .sum();
    let snippets: usize = pages
        .iter()
        .flat_map(|p| p["items"].as_array().into_iter().flatten())
        .map(|item| item["snippets"].as_array().map_or(0, |a| a.len()))
        .sum();
    (hit_queries, items, snippets)
}

/// AC-REL-03（形式一）：清空索引库后重建，逐项一致。
#[test]
fn ac_rel_03_wipe_and_rebuild_is_item_by_item_identical() {
    let dir = setup_vault();
    let pool = open(dir.path()).expect("建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("首次索引");
    let amb = ambiguous_candidates(&pool);
    assert_eq!(amb.len(), 1, "夹具必须产生一条 ambiguous 链接");
    assert_ne!(amb[0], "[]", "ambiguous_candidates 必须非空");
    let first = snapshot(&pool);
    assert!(first.len() > 200, "快照不应为空：{}", first.len());
    assert!(
        first.contains(&format!("{:?}", amb[0])),
        "快照必须包含 link.ambiguous_candidates（P1-05）；候选 {amb:?}"
    );
    pool.with_writer(|conn| {
        conn.execute_batch(
            "BEGIN IMMEDIATE; DELETE FROM note_fts; DELETE FROM file_tag; DELETE FROM file_alias; \
             DELETE FROM link; DELETE FROM block_id; DELETE FROM heading; DELETE FROM tag; \
             DELETE FROM file; DELETE FROM meta; COMMIT;",
        )
        .map_err(|_| AppError::db("清空索引库"))
    })
    .expect("清空");
    assert!(
        !snapshot(&pool).contains('|'),
        "清空后不应还有任何数据行（分隔符不计）"
    );
    full_index(&pool, dir.path(), |_, _| {}).expect("重建");
    assert_eq!(first, snapshot(&pool), "AC-REL-03：重建后必须逐项一致");
}

/// AC-REL-03（形式二）：物理删除索引库目录后重建，逐项一致。
#[test]
fn ac_rel_03_rebuild_after_deleting_index_files_is_identical() {
    let dir = setup_vault();
    let (first, meta_first, amb) = {
        let pool = open(dir.path()).expect("建索引库");
        full_index(&pool, dir.path(), |_, _| {}).expect("首次索引");
        let amb = ambiguous_candidates(&pool);
        (snapshot(&pool), meta_snapshot(&pool), amb)
    };
    assert_eq!(amb.len(), 1, "夹具必须产生一条 ambiguous 链接");
    assert_ne!(amb[0], "[]", "ambiguous_candidates 必须非空");
    assert!(
        first.contains(&format!("{:?}", amb[0])),
        "快照必须包含 link.ambiguous_candidates（P1-05）；候选 {amb:?}"
    );
    let index_dir = dir.path().join(".knowlpad");
    // 审计 T-14：此前只把删除结果 **println** 出来，从不断言 ——
    // 若 remove_dir_all 失败（占用/权限），下面比对的其实是"在**已有**索引上重建"，
    // 也就是**形式一**，而这条用例自称"形式二"。关键前提必须断言。
    let removed = fs::remove_dir_all(&index_dir);
    assert!(
        removed.is_ok(),
        "物理删除索引目录必须成功，否则本用例退化成另一种情形：{removed:?}"
    );
    assert!(
        !index_dir.exists(),
        "remove_dir_all 返回 Ok 之后目录不应仍然存在（平台异常）"
    );
    let pool = open(dir.path()).expect("重建索引库");
    full_index(&pool, dir.path(), |_, _| {}).expect("重建索引");
    assert_eq!(
        first,
        snapshot(&pool),
        "AC-REL-03：重建后必须逐项一致（删除成功={}）",
        removed.is_ok()
    );
    assert_eq!(
        meta_first,
        meta_snapshot(&pool),
        "AC-REL-03：meta 的确定性键（签名/版本/Vault 根）重建后必须一致"
    );
}

/// AC-REL-03 的第二前提（P1-05）：**回收站非空**时删除整个 `.knowlpad/`。
///
/// PRD §6.2.2：`回收站内项目在删除 .knowlpad 时一并消失，测试需分别覆盖两种前提`。
/// 本用例同时钉住 FR-SIG-04 的**警示计数前提**：删除前 `internal_data_preview` 必须能报出
/// 回收站条目数、备份条目数与合计（否则 UI 的「删除会一并删除 N 项」警示没有数据来源）；
/// 删除后这三项归零、回收站实体与 manifest 一并消失、活笔记 + 全表 + 搜索结果与删除前一致。
#[test]
fn ac_rel_03_delete_internal_dir_with_non_empty_trash_loses_trash_but_rebuilds_live_data() {
    let dir = setup_vault_with_trash_candidate();
    let root = dir.path();
    let pool = Arc::new(open(root).expect("建索引库"));
    full_index(&pool, root, |_, _| {}).expect("首次索引");

    // 真实回收站状态：把被 [[待删]] 指向的笔记移入 .knowlpad/trash、写 manifest intent+commit，
    // 并放一个覆盖前备份（FR-SIG-04 的另一类待删除数据）。
    trash_pending_note(root);
    // 走真实增量入口把已移入回收站的笔记从索引移除（含 FTS 行与链接重裁决）——
    // 全量 Force 重建只重写盘上仍存在的文件，不会替删除/回收站路径清理旧行。
    crate::index_watch::apply_changes(
        &pool,
        root,
        &[crate::index_watch::Change::Removed("待删.md".into())],
        |_| {},
    )
    .expect("移入回收站后增量移除索引行");

    // 前提一：回收站非空（manifest 可解析 1 项、实体仍在）。
    let trash_before = kp_domain::trash_list::list_trash(root, None).expect("列回收站");
    assert_eq!(trash_before.total, 1, "回收站非空前提必须成立");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = '待删' AND status = 'dangling'",
        ),
        1,
        "已移入回收站的笔记不得留在 file 表，指向它的链接应为 dangling"
    );
    let amb = ambiguous_candidates(&pool);
    assert_eq!(amb.len(), 1, "夹具必须产生一条 ambiguous 链接");
    assert_ne!(amb[0], "[]", "ambiguous_candidates 必须非空");

    // 前提二（FR-SIG-04 警示计数）：internal_data_preview 必须数出待删条目。
    let preview = {
        let preview_state = AppState::new();
        preview_state.set_root(Some(root.to_path_buf()));
        crate::commands::internal_data::internal_data_preview_impl(&preview_state)
            .expect("FR-SIG-04 警示计数")
    };
    assert_eq!(preview.trash_items, 1, "警示计数：回收站条目数");
    assert_eq!(preview.backup_entries, 1, "警示计数：备份文件数");
    assert_eq!(preview.total_entries, 2, "警示计数：合计待删条目");

    let first = snapshot(&pool);
    let meta_first = meta_snapshot(&pool);
    let search_state = state_for(root, &pool);
    let before = run_hundred_queries(&search_state);
    let (hit_queries, items, snippets) = page_stats(&before);
    assert!(
        hit_queries > 0 && items > 0 && snippets > 0,
        "基线搜索必须有命中与片段"
    );
    assert!(
        first.contains(&format!("{:?}", amb[0])),
        "快照必须包含 link.ambiguous_candidates；候选 {amb:?}"
    );
    // 删除目录前必须释放全部索引库连接（Windows 上打开的文件句柄会阻止 remove_dir_all）。
    drop(search_state);
    drop(pool);

    let index_dir = root.join(".knowlpad");
    let removed = fs::remove_dir_all(&index_dir);
    assert!(
        removed.is_ok(),
        "物理删除整个 .knowlpad 必须成功（否则回收站非空前提未真正触发）：{removed:?}"
    );
    assert!(!index_dir.exists(), "删除后 .knowlpad 不应仍存在");
    assert!(
        !root.join(".knowlpad/trash/2026-12/待删.md").exists(),
        "回收站实体应随 .knowlpad 一并删除（PRD 明示的预期行为）"
    );

    let pool = Arc::new(open(root).expect("重建索引库"));
    full_index(&pool, root, |_, _| {}).expect("重建索引");
    assert_eq!(
        first,
        snapshot(&pool),
        "AC-REL-03（回收站非空前提）：活笔记/链接/标签/标题/FTS/歧义候选重建后必须逐项一致"
    );
    assert_eq!(meta_first, meta_snapshot(&pool), "meta 确定性键应一致");
    let state = state_for(root, &pool);
    let after = run_hundred_queries(&state);
    assert_pages_equal(&before, &after, "回收站非空前提：删除 .knowlpad 重建后");
    let trash_after = kp_domain::trash_list::list_trash(root, None).expect("列删除后的回收站");
    assert_eq!(
        trash_after.total, 0,
        "回收站条目随 .knowlpad 一并消失（非空前提的预期结果，不是重建丢失活数据）"
    );
    let preview = {
        let preview_state = AppState::new();
        preview_state.set_root(Some(root.to_path_buf()));
        crate::commands::internal_data::internal_data_preview_impl(&preview_state)
            .expect("删除后 FR-SIG-04 计数")
    };
    assert_eq!(preview.total_entries, 0, "删除后待删条目应归零");
    println!(
        "AC-REL-03（回收站非空前提）：删除前回收站 1 + 备份 1 = 2 项，删除后 0；\
         活数据快照逐字符一致；100 查询完整结果集一致（命中查询 {hit_queries}/100，条目 {items}，片段 {snippets}）"
    );
}

/// AC-REL-03 的第一前提（P1-05）：**回收站为空**时删除整个 `.knowlpad/`，逐表逐字段重建一致。
#[test]
fn ac_rel_03_delete_internal_dir_with_empty_trash_rebuilds_identically() {
    let dir = setup_vault();
    let root = dir.path();
    let pool = Arc::new(open(root).expect("建索引库"));
    full_index(&pool, root, |_, _| {}).expect("首次索引");

    // 前提：回收站为空（manifest 不存在 ⇒ list_trash.total=0；预览计数也为 0）。
    let trash_before = kp_domain::trash_list::list_trash(root, None).expect("列回收站");
    assert_eq!(trash_before.total, 0, "回收站为空前提必须成立");
    let preview = {
        let preview_state = AppState::new();
        preview_state.set_root(Some(root.to_path_buf()));
        crate::commands::internal_data::internal_data_preview_impl(&preview_state)
            .expect("FR-SIG-04 警示计数")
    };
    assert_eq!(preview.total_entries, 0, "回收站与备份均为空");

    let amb = ambiguous_candidates(&pool);
    assert_eq!(amb.len(), 1, "夹具必须产生一条 ambiguous 链接");
    assert_ne!(amb[0], "[]", "ambiguous_candidates 必须非空");
    let first = snapshot(&pool);
    let meta_first = meta_snapshot(&pool);
    assert!(
        first.contains(&format!("{:?}", amb[0])),
        "快照必须包含 link.ambiguous_candidates；候选 {amb:?}"
    );
    let search_state = state_for(root, &pool);
    let before = run_hundred_queries(&search_state);
    let (hit_queries, items, snippets) = page_stats(&before);
    assert!(
        hit_queries > 0 && items > 0 && snippets > 0,
        "基线搜索必须有命中与片段"
    );

    let note_before = fs::read_to_string(root.join("甲.md")).expect("读甲.md");
    // 删除目录前必须释放全部索引库连接（Windows 上打开的文件句柄会阻止 remove_dir_all）。
    drop(search_state);
    drop(pool);
    let removed = fs::remove_dir_all(root.join(".knowlpad"));
    assert!(removed.is_ok(), ".knowlpad 必须可删除：{removed:?}");
    assert!(
        !root.join(".knowlpad").exists(),
        ".knowlpad 删除后不应仍存在"
    );

    let pool = Arc::new(open(root).expect("重建索引库"));
    full_index(&pool, root, |_, _| {}).expect("重建索引");
    assert_eq!(
        first,
        snapshot(&pool),
        "AC-REL-03（回收站为空前提）：删除整个 .knowlpad 后重建必须逐表逐字段一致"
    );
    assert_eq!(meta_first, meta_snapshot(&pool), "meta 确定性键应一致");
    let state = state_for(root, &pool);
    let after = run_hundred_queries(&state);
    assert_pages_equal(&before, &after, "回收站为空前提：删除 .knowlpad 重建后");
    assert_eq!(
        note_before,
        fs::read_to_string(root.join("甲.md")).expect("读甲.md"),
        "删除 .knowlpad 不得触碰用户笔记"
    );
    assert_eq!(
        kp_domain::trash_list::list_trash(root, None)
            .expect("列回收站")
            .total,
        0,
        "回收站仍为空"
    );
    println!(
        "AC-REL-03（回收站为空前提）：删除整个 .knowlpad 后重建逐表一致；\
         100 查询完整结果集一致（命中查询 {hit_queries}/100，条目 {items}，片段 {snippets}）"
    );
}

/// DEBT-04：10 万文件 + 1 万链接规模下的裁决耗时实测（直接灌行，避免真实文件 IO）。
#[test]
fn debt_04_link_candidates_scale_to_100k_files() {
    let _guard = HEAVY_SCALE_TEST.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().expect("临时目录");
    let pool = open(dir.path()).expect("建索引库");
    pool.with_writer(|conn| {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(|_| AppError::db("开启灌数事务"))?;
        for i in 0..100_000i64 {
            conn.execute(
                "INSERT INTO file (rel_path, name, stem, ext, kind, size_bytes, mtime_ms, content_hash, deleted, indexed_at) \
                 VALUES (?1, ?2, ?2, 'md', 'note', 1, 1, 'h', 0, 1)",
                params![format!("dir{}/note{i}.md", i % 100), format!("note{i}")],
            )
            .map_err(|_| AppError::db("灌文件行"))?;
        }
        for j in 0..10_000i64 {
            conn.execute(
                "INSERT INTO link (src_file_id, dst_file_id, target_ref, link_kind, status, line, col) \
                 VALUES (1, NULL, ?1, 'link', 'dangling', 1, 1)",
                params![format!("note{j}")],
            )
            .map_err(|_| AppError::db("灌链接行"))?;
        }
        conn.execute_batch("COMMIT").map_err(|_| AppError::db("提交灌数"))?;
        Ok(())
    })
    .expect("灌入 10 万文件");
    let started = Instant::now();
    let outcome = pool
        .with_writer(|conn| crate::index_resolve::resolve_links(conn))
        .expect("裁决");
    let ms = started.elapsed().as_millis();
    println!(
        "DEBT-04：10 万文件 / 1 万链接，裁决耗时 {ms} ms（resolved={} ）",
        outcome.resolved
    );
    assert_eq!(
        outcome.resolved, 10_000,
        "每个目标都应在 10 万文件里唯一命中"
    );
    // 说明：DEBT-04 的**本机实测**为 10 万文件 / 1 万链接约 2.4 秒（改造前 750 秒）；
    // CI runner（尤其 Windows）明显更慢，因此这里只设「防病理退化」的宽松上限 —— 精确数字看上面打印的实测值。
    assert!(
        ms < 120_000,
        "裁决耗时 {ms} ms 超出宽松上限（说明法复杂度退化回逐条扫表？）"
    );
}
/// **AC-REL-03 的"任意 100 查询"**：比对重建前后**完整搜索结果集**（不是只比 COUNT(*））。
///
/// P1-05 复核指出旧用例只比 `SELECT count(*)`，无法证明「搜索结果集完全相同」；
/// 现改为命令层 `search_fulltext_impl` 的完整 `SearchResultPage`（含 rel_path/name/mtime/score/
/// hit_count/片段/顺序），见 [`hundred_queries`] 的口径说明。
#[test]
fn ac_rel_03_hundred_queries_are_stable_across_rebuild() {
    let dir = setup_vault();
    let root = dir.path();
    let pool = Arc::new(open(root).expect("建索引库"));
    full_index(&pool, dir.path(), |_, _| {}).expect("首次索引");
    let amb = ambiguous_candidates(&pool);
    assert_eq!(amb.len(), 1, "夹具必须产生一条 ambiguous 链接");
    assert_ne!(amb[0], "[]", "ambiguous_candidates 必须非空");
    let state = state_for(root, &pool);
    let before = run_hundred_queries(&state);
    let (hit_queries, items, snippets) = page_stats(&before);
    assert!(hit_queries > 0, "至少应有查询命中");
    assert!(items > 0, "结果集不应为空");
    assert!(snippets > 0, "完整结果集必须包含片段（FR-SEARCH-04）");
    assert!(
        before.iter().any(|p| p["total"].as_i64().unwrap_or(0) >= 3),
        "夹具应有跨多篇命中的查询，以检验结果顺序"
    );
    println!(
        "AC-REL-03（100 查询完整结果集）：命中查询 {hit_queries}/100，结果条目 {items}，片段 {snippets}；ambiguous_candidates={amb:?}"
    );
    pool.with_writer(|conn| {
        conn.execute_batch(
            "BEGIN IMMEDIATE; DELETE FROM note_fts; DELETE FROM file_tag; DELETE FROM file_alias; \
             DELETE FROM link; DELETE FROM block_id; DELETE FROM heading; DELETE FROM tag; \
             DELETE FROM file; DELETE FROM meta; COMMIT;",
        )
        .map_err(|_| AppError::db("清空"))
    })
    .expect("清空");
    full_index(&pool, dir.path(), |_, _| {}).expect("重建");
    let after = run_hundred_queries(&state);
    assert_pages_equal(&before, &after, "清空索引库后重建");
}
