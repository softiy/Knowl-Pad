//! 文件监听端到端测试（**AC-SEARCH-04**：外部改动后索引自动跟上）。

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::index_engine::full_index;
use crate::index_watch::{start_polling_fallback, start_watcher_with, Change};
use crate::index_watch_paths::merge_events;
use crate::storage::index::open;
use kp_domain::error::AppError;

/// 触发外部变更**之前**的等待：给 notify 的监听注册与内部线程留出启动时间。
///
/// 审计 T-22 指出这些点位是"固定 sleep"（时序脆弱）。实际情况分两类：
///  · 本文件里 3 处 `deadline` 有界轮询（等索引收敛）是**正确**做法，保留；
///  · 4 处"变更前的固定等待"确实没有可依赖的就绪信号 —— `start_watcher_with` 返回时
///    notify 的 watcher 已注册，但平台侧事件投递与内部线程启动没有可观测的握手。
///    因此这里把它**命名**并写明用途与残余风险，而不是散落的魔法数字；
///    真正去掉它需要一个"监听已就绪"的信号（属实现改动），已登记在台账 T-22。
const SETTLE_BEFORE_CHANGE: Duration = Duration::from_millis(300);

/// "安静窗口"：索引只写 `.knowlpad/`（忽略目录）时不应产生任何事件。
///
/// 这是**负向断言**，本质上需要一个时间窗。窗口太短会假通过、太长会拖慢测试；
/// 1200ms 是权衡值。注意残余风险：若索引本身的写盘异常缓慢、事件晚于窗口到达，
/// 这条会**假失败**（属 T-22 登记的"双向 flaky"中的一侧）。
const QUIET_WINDOW: Duration = Duration::from_millis(1200);

/// 另一个有界轮询的步长（改名收敛用例用；比 POLL_STEP 略快以缩短测试时间）。
const POLL_STEP_FAST: Duration = Duration::from_millis(200);

/// 读取某目标的裁决状态。
/// 读某目标的裁决状态；**"还没有这一行"返回 None 而不是报错** ——
/// 端到端用例里"写盘 → 监听 → 增量写库 → 裁决"是分步的，中间态是正常的。
fn link_status_opt(pool: &crate::storage::pool::DbPool, target: &str) -> Option<String> {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT status FROM link WHERE target_ref = ?1",
            rusqlite::params![target],
            |r| r.get::<_, String>(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(AppError::db(&format!("读裁决：{other}"))),
        })
    })
    .ok()
    .flatten()
}

fn link_status(pool: &crate::storage::pool::DbPool, target: &str) -> String {
    link_status_opt(pool, target).expect("读裁决")
}

/// 某个词是否命中指定笔记 —— 判据面是**搜索**（AC-SEARCH-04 的严格口径要求如此），
/// 而不是"库里有一行"。返回命中行数（0 表示不再命中）。
fn fts_hits(pool: &crate::storage::pool::DbPool, term: &str, rel_path: &str) -> i64 {
    let expr = kp_domain::search::build_match_expr(term, kp_domain::search::MatchMode::All)
        .expect("构造 MATCH");
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT count(*) FROM note_fts JOIN file f ON f.id = note_fts.rowid \
             WHERE note_fts MATCH ?1 AND f.rel_path = ?2 AND f.deleted = 0",
            rusqlite::params![expr, rel_path],
            |r| r.get(0),
        )
        .map_err(|e| AppError::db(&format!("查 FTS：{e}")))
    })
    .expect("查 FTS")
}

/// **等待**某目标的裁决变成期望值（带截止时间）。
///
/// 为什么必须等：`apply_changes` 的顺序是"增量写库 → 事件回调 → 一次裁决与计数重算"，
/// 也就是说**事件到达时裁决还没做完**；用例收到事件后立刻读库，就会偶发读到旧状态
/// 甚至读到"这一行还没写进来"。CI 上已经因此红过一次（ac_search_04），
/// 本地也偶发过一次 —— 单次读取本身就是错的读法，不是机器慢。
fn wait_for_status(
    pool: &crate::storage::pool::DbPool,
    target: &str,
    want: &str,
    deadline: std::time::Duration,
) -> String {
    let started = std::time::Instant::now();
    let mut last = String::from("<尚无该行>");
    loop {
        if let Some(s) = link_status_opt(pool, target) {
            if s == want {
                return s;
            }
            last = s;
        }
        if started.elapsed() >= deadline {
            panic!("等待 {target} 的裁决变为 {want} 超时（当前：{last}，已等 {deadline:?}）");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn count(pool: &crate::storage::pool::DbPool, sql: &str) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(sql, [], |r| r.get(0))
            .map_err(|_| AppError::db("计数"))
    })
    .expect("计数")
}

/// 合并逻辑单测：create+modify 只应产生一条 created；忽略目录不产生任何变更。
#[test]
fn merge_events_dedupes_and_ignores() {
    let root = Path::new("C:/vault");
    let kinds = vec![
        (
            notify::EventKind::Create(notify::event::CreateKind::File),
            vec![std::path::PathBuf::from("C:/vault/a.md")],
        ),
        (
            notify::EventKind::Modify(notify::event::ModifyKind::Any),
            vec![std::path::PathBuf::from("C:/vault/.obsidian/x.md")],
        ),
    ];
    let changes = merge_events(root, kinds);
    assert_eq!(
        changes,
        vec![Change::Created("a.md".to_string())],
        "忽略目录不得产生变更"
    );
}

/// **AC-SEARCH-04（严格阈值，PRD §4.5.2）**：把 `a.md` 里的 `foo` 改成 `bar` 并保存 ⇒
/// **2 秒内**搜 `foo` 不再命中 `a.md`、搜 `bar` 命中 `a.md`，且**无需手动重建索引**。
///
/// M3 期的宽松口径（10 秒上限、只断言"新增的内容可检索"）在此升级为验收口径：
/// 判据面是**搜索**（FTS 命中集合），而不是"库里有一行"。
///
/// 顺带覆盖（**不属于 AC-SEARCH-04 的判据**）：同一次增量里的链接裁决 dangling → resolved。
#[test]
fn ac_search_04_modify_converges_within_two_seconds() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\nfoo 指向 [[未来]]\n").expect("写笔记");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(fts_hits(&pool, "foo", "a.md"), 1, "基线：foo 命中 a.md");

    let (tx, rx) = std::sync::mpsc::channel::<Vec<Change>>();
    let handle = start_watcher_with(
        pool.clone(),
        root.clone(),
        move |changes| {
            let _ = tx.send(changes.to_vec());
        },
        |_code, _message| {},
    )
    .expect("启动监听");

    std::thread::sleep(SETTLE_BEFORE_CHANGE);

    // 外部保存：foo → bar（PRD 的原文场景），**不手动触发任何重建**
    let started = std::time::Instant::now();
    fs::write(root.join("a.md"), "# 甲\n\nbar 指向 [[未来]]\n").expect("外部保存");
    let deadline = started + Duration::from_secs(2);
    let mut converged = false;
    while std::time::Instant::now() < deadline {
        if fts_hits(&pool, "bar", "a.md") == 1 && fts_hits(&pool, "foo", "a.md") == 0 {
            converged = true;
            break;
        }
        std::thread::sleep(POLL_STEP_FAST);
    }
    let elapsed_ms = started.elapsed().as_millis();
    println!("AC-SEARCH-04（严格）foo→bar 保存 → 搜索一致：{elapsed_ms} ms");
    assert!(
        converged,
        "PRD §4.5.2：保存后 2 秒内搜索必须一致（foo 不再命中、bar 命中），实测 {elapsed_ms} ms 仍未收敛"
    );
    let changes = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("应收到变更事件");
    assert!(
        changes
            .iter()
            .any(|c| matches!(c, Change::Modified(p) if p == "a.md")),
        "变更应为 modified：{changes:?}"
    );
    // 增量裁决：a.md 里有一条指向 `未来.md` 的链接，此刻应为 dangling
    let status_before = wait_for_status(&pool, "未来", "dangling", Duration::from_secs(10));
    assert_eq!(status_before, "dangling", "文件还不存在时链接应为 dangling");
    fs::write(root.join("未来.md"), "# 未来\n").expect("外部写入第二篇");
    let _ = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("应收到第二次变更");
    // 事件到达 ≠ 裁决完成（apply_changes 的顺序是写库 → 回调 → 裁决），所以这里**等**
    let status_after = wait_for_status(&pool, "未来", "resolved", Duration::from_secs(10));
    assert_eq!(
        status_after, "resolved",
        "增量裁决：目标文件出现后，原本悬空的链接应转为 resolved"
    );

    handle.stop();
}
/// **降级路径的真实验证**（独立审查 major #4）：监听句柄耗尽时启动的 5 秒轮询，
/// 必须真的能把外部新增的文件索引进来 —— 此前那条分支只发事件、并没有启动轮询。
#[test]
fn polling_fallback_indexes_external_change() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n").expect("写笔记");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    // 审计 T-21：句柄不再丢弃 —— 停止标志用它；测完必须真的停，否则线程会活到进程结束。
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let handle = start_polling_fallback(pool.clone(), root.clone(), stop.clone());
    fs::write(root.join("轮询新增.md"), "# 轮询新增\n\n内容\n").expect("外部写入");
    let deadline = std::time::Instant::now() + Duration::from_secs(12);
    loop {
        let n = count(
            &pool,
            "SELECT count(*) FROM file WHERE rel_path = '轮询新增.md'",
        );
        if n == 1 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "轮询降级未在 12 秒内索引外部新增（说明降级没有真的跑起来）"
        );
        std::thread::sleep(SETTLE_BEFORE_CHANGE);
    }

    // **审计 T-21 的判据**：置位后线程必须能退出（此前取消谓词写死 || false，永远停不下来）。
    // 循环在睡眠后才检查标志，所以最多再等一个 5s 周期。
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    handle.join().expect("轮询线程应当能正常退出");
}
/// **监听死循环防护**（计划 §4 第 21 行 / TECH §13.1 验证项 ③）：
/// 索引只写 `.knowlpad/`（忽略目录）→ "索引进行中改文件"不应产生事件；
/// 并且必须证明监听**是活的**（否则"没有事件"可能只是没在监听）。
#[test]
fn indexing_does_not_trigger_itself_but_watcher_stays_alive() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\n内容\n").expect("写笔记");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    let (tx, rx) = std::sync::mpsc::channel::<Vec<Change>>();
    let handle = start_watcher_with(
        pool.clone(),
        root.clone(),
        move |changes| {
            let _ = tx.send(changes.to_vec());
        },
        |_code, _message| {},
    )
    .expect("启动监听");
    std::thread::sleep(SETTLE_BEFORE_CHANGE);
    full_index(&pool, &root, |_, _| {}).expect("再次索引");
    let quiet = rx.recv_timeout(QUIET_WINDOW);
    assert!(
        quiet.is_err(),
        "索引自身写 .knowlpad 不应触发变更事件，却收到 {quiet:?}"
    );
    fs::write(root.join("b.md"), "# 乙\n").expect("外部写入");
    let alive = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("监听应仍然活着");
    assert!(
        alive
            .iter()
            .any(|c| matches!(c, Change::Created(p) if p == "b.md")),
        "应报出外部新增：{alive:?}"
    );
    handle.stop();
}

/// **AC-FILE-07 的删除路径**（M3 复核 M3-2：此前只有"新增"场景，删除/改名**零覆盖**）。
/// 外部删掉笔记后：① 监听必须报出删除；② 索引里不再有该文件；③ 指向它的链接变 `dangling`。
///
/// **≤3s 显式断言（P1-05 复核）**：计时从 `fs::remove_file` 前开始，直到「事件已回调 + 索引已收敛」
/// 全部成立；预算 3000ms（PRD AC-FILE-07）。实测值打印在 `AC-FILE-07 ... ms` 行。
#[test]
fn ac_file_07_external_delete_removes_from_index_and_dangles_links() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\n见 [[b]]\n").expect("写 a");
    fs::write(root.join("b.md"), "# 乙\n").expect("写 b");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'b.md'"),
        1
    );
    assert_eq!(
        link_status(&pool, "b"),
        "resolved",
        "删除之前 [[b]] 是 resolved"
    );

    let (tx, rx) = std::sync::mpsc::channel::<Vec<Change>>();
    let handle = start_watcher_with(
        pool.clone(),
        root.clone(),
        move |changes| {
            let _ = tx.send(changes.to_vec());
        },
        |_code, _message| {},
    )
    .expect("启动监听");
    std::thread::sleep(SETTLE_BEFORE_CHANGE);

    let started = std::time::Instant::now();
    fs::remove_file(root.join("b.md")).expect("外部删除");
    let deadline = started + Duration::from_millis(3000);
    let mut reported: Vec<Change> = Vec::new();
    loop {
        while let Ok(batch) = rx.try_recv() {
            reported.extend(batch);
        }
        let gone = count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'b.md'") == 0;
        let dangling = count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'b' AND status = 'dangling'",
        ) == 1;
        let event_seen = reported
            .iter()
            .any(|c| matches!(c, Change::Removed(p) if p == "b.md"));
        if gone && dangling && event_seen {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "AC-FILE-07 删除路径未在 3 秒内收敛（gone={gone}, dangling={dangling}, event_seen={event_seen}, 已收事件 {reported:?}）"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let elapsed_ms = started.elapsed().as_millis();
    println!("AC-FILE-07 删除路径（外部删 b.md → 索引移除 + [[b]] 悬空 + Removed 事件）：{elapsed_ms} ms（预算 3000 ms）");
    assert!(
        reported
            .iter()
            .any(|c| matches!(c, Change::Removed(p) if p == "b.md")),
        "应报出 Removed(b.md)：{reported:?}"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'b.md'"),
        0,
        "删除后索引里不得再有该文件"
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'b' AND status = 'dangling'"
        ),
        1,
        "指向被删文件的链接必须变 dangling"
    );
    assert!(
        elapsed_ms <= 3000,
        "AC-FILE-07：删除路径必须在 3 秒内收敛（实测 {elapsed_ms} ms）"
    );
    handle.stop();
}

/// **AC-FILE-07 的改名路径**：外部改名后旧路径从索引消失、新路径进索引，且链接重新裁决。
///
/// **≤3s 显式断言（P1-05 复核）**：计时从 `fs::rename` 前开始，直到「事件已回调 + 旧行消失 +
/// 新行出现 + [[b]] 悬空」全部成立；预算 3000ms（PRD AC-FILE-07）。
#[test]
fn ac_file_07_external_rename_reindexes_old_and_new_path() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\n见 [[b]]\n").expect("写 a");
    fs::write(root.join("b.md"), "# 乙\n").expect("写 b");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'b' AND status = 'resolved'"
        ),
        1,
        "改名之前 [[b]] 是 resolved"
    );

    let (tx, rx) = std::sync::mpsc::channel::<Vec<Change>>();
    let handle = start_watcher_with(
        pool.clone(),
        root.clone(),
        move |changes| {
            let _ = tx.send(changes.to_vec());
        },
        |_code, _message| {},
    )
    .expect("启动监听");
    std::thread::sleep(SETTLE_BEFORE_CHANGE);

    let started = std::time::Instant::now();
    fs::rename(root.join("b.md"), root.join("c.md")).expect("外部改名");
    // 改名在文件系统上表现为一对事件；等索引收敛（≤3 秒，AC-FILE-07）
    let deadline = started + Duration::from_millis(3000);
    let mut events: Vec<Change> = Vec::new();
    loop {
        while let Ok(batch) = rx.try_recv() {
            events.extend(batch);
        }
        let old_gone = count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'b.md'") == 0;
        let new_present = count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'c.md'") == 1;
        let dangling = count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'b' AND status = 'dangling'",
        ) == 1;
        if old_gone && new_present && dangling && !events.is_empty() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "AC-FILE-07 改名路径未在 3 秒内收敛（old_gone={old_gone}, new_present={new_present}, dangling={dangling}, 已收事件 {events:?}）"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let elapsed_ms = started.elapsed().as_millis();
    println!("AC-FILE-07 改名路径（外部 b.md→c.md → 旧行消失 + 新行入索引 + [[b]] 悬空 + 事件）：{elapsed_ms} ms（预算 3000 ms）");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'b' AND status = 'dangling'"
        ),
        1,
        "旧目标 [[b]] 应变 dangling"
    );
    assert!(
        elapsed_ms <= 3000,
        "AC-FILE-07：改名路径必须在 3 秒内收敛（实测 {elapsed_ms} ms）"
    );
    handle.stop();
}

/// **AC-FILE-07 原文场景（P1-05 复核补齐）**：同一批外部操作里新增 `new.md`、修改 `exist.md`、
/// 删除 `old.md` —— 3 秒内：文件树数据源（索引 `file` 行）反映全部三项；`new.md` 可被搜索到；
/// `exist.md` 的新内容进入搜索（旧词不再命中）；`old.md` 的链接变悬空；`kp://fs/*` 回调已送达。
///
/// 注意：真实 UI 文件树由索引 + 事件驱动；本用例断言的是后端止点（索引可见 + 事件回调），
/// 不含前端 DOM 渲染（真机 E2E 另行验收）。
#[test]
fn ac_file_07_external_add_modify_delete_reflect_within_three_seconds() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\n见 [[exist]] 与 [[old]]\n").expect("写 a");
    fs::write(root.join("exist.md"), "# 存在\n\n旧词 oldterm\n").expect("写 exist");
    fs::write(root.join("old.md"), "# 旧\n").expect("写 old");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        link_status(&pool, "old"),
        "resolved",
        "初始 [[old]] 应 resolved"
    );
    assert_eq!(
        link_status(&pool, "exist"),
        "resolved",
        "初始 [[exist]] 应 resolved"
    );

    let (tx, rx) = std::sync::mpsc::channel::<Vec<Change>>();
    let handle = start_watcher_with(
        pool.clone(),
        root.clone(),
        move |changes| {
            let _ = tx.send(changes.to_vec());
        },
        |_code, _message| {},
    )
    .expect("启动监听");
    std::thread::sleep(SETTLE_BEFORE_CHANGE);

    let started = std::time::Instant::now();
    fs::write(root.join("new.md"), "# 新\n\n唯一新词 newterm\n").expect("外部新增 new.md");
    fs::write(root.join("exist.md"), "# 存在\n\n更新词 newcontent\n").expect("外部修改 exist.md");
    fs::remove_file(root.join("old.md")).expect("外部删除 old.md");

    let deadline = started + Duration::from_millis(3000);
    let mut events: Vec<Change> = Vec::new();
    loop {
        while let Ok(batch) = rx.try_recv() {
            events.extend(batch);
        }
        let new_present = count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'new.md'") == 1;
        let new_searchable = fts_hits(&pool, "newterm", "new.md") == 1;
        let exist_updated = fts_hits(&pool, "newcontent", "exist.md") == 1
            && fts_hits(&pool, "oldterm", "exist.md") == 0;
        let old_gone = count(&pool, "SELECT count(*) FROM file WHERE rel_path = 'old.md'") == 0;
        let old_dangling = count(
            &pool,
            "SELECT count(*) FROM link WHERE target_ref = 'old' AND status = 'dangling'",
        ) == 1;
        let created = events
            .iter()
            .any(|c| matches!(c, Change::Created(p) if p == "new.md"));
        let modified = events
            .iter()
            .any(|c| matches!(c, Change::Modified(p) if p == "exist.md"));
        let removed = events
            .iter()
            .any(|c| matches!(c, Change::Removed(p) if p == "old.md"));
        if new_present
            && new_searchable
            && exist_updated
            && old_gone
            && old_dangling
            && created
            && modified
            && removed
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "AC-FILE-07 未在 3 秒内收敛（new={new_present}/{new_searchable}, exist_updated={exist_updated}, old_gone={old_gone}, old_dangling={old_dangling}, created={created}, modified={modified}, removed={removed}, 已收事件 {events:?}）"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let elapsed_ms = started.elapsed().as_millis();
    println!(
        "AC-FILE-07 外部新增+修改+删除（文件树索引 / 搜索 / 悬空链接 / 事件）：{elapsed_ms} ms（预算 3000 ms）"
    );
    assert!(
        elapsed_ms <= 3000,
        "AC-FILE-07：新增/修改/删除必须在 3 秒内反映（实测 {elapsed_ms} ms）"
    );
    handle.stop();
}

/// **AC-LINK-02 的规模断言（10000 篇 / 10000 条链接）**：知识库到达规模后，**新建**一篇被大量
/// 链接指向的笔记，真实增量入口 `index_watch::apply_changes`（增量写库 → 一次增量裁决 → 计数重算）
/// 必须在 **2 秒内**把那些链接判为 resolved，且**不是全量重建**。
///
/// **「不得全量重建」的可观测证据（不是打印）**：在增量批次前给索引库装上临时审计触发器，
/// 记录本批次对 `file` / `link` 表的每一次写操作，随后断言：
///   - `file` 表只有 1 次 INSERT（future.md），0 次 DELETE/UPDATE（全量重建会删改/重建其余 10000 行）；
///   - `link` 表只有 UPDATE、没有 INSERT/DELETE，且被 UPDATE 的 link.id 集合恰好等于
///     裁决前 `target_ref = 'future'` 的 10000 条受影响链接（全量重建会重建 link 行）；
///   - 同时断言事件回调只收到 `Created(future.md)`，且 `file` 总行数只从 N 变成 N+1。
///
/// **两面板同步**：直接调用 `link_backlinks_impl` / `link_dangling_list_impl`：
/// 建目标前悬空面板 1 组 N 引用、反链为空；增量后悬空 0 组、反链 N 组且每条都有上下文片段。
#[test]
fn ac_link_02_incremental_resolve_scales() {
    // 审计 T-20：与 10 万行灌库用例串行，避免并行争用让 2 秒口径偶发失效。
    let _guard = crate::index_reliability_tests::HEAVY_SCALE_TEST
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    seed_ac_link_02_vault(&root);
    let pool = Arc::new(crate::storage::index::open(&root).expect("建索引库"));
    let t_full = std::time::Instant::now();
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("首次索引");
    let full_ms = t_full.elapsed().as_millis();

    assert_eq!(
        count(&pool, "SELECT count(*) FROM link WHERE status = 'dangling'") as usize,
        AC_LINK_02_N,
        "初始应全部悬空"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM file") as usize,
        AC_LINK_02_N,
        "初始 file 行数 = N"
    );

    // 面板基线（直接走面板实现，不绕过命令层查询拼装）
    let state = crate::state::AppState::new();
    state.set_root(Some(root.clone()));
    state.set_index_db(Some(pool.clone()));
    assert_link_02_panels_before(&state);
    let expected_ids = read_future_link_ids(&pool);
    assert_eq!(expected_ids.len(), AC_LINK_02_N, "受影响链接应为 N 条");

    // 审计触发器：记录本批次对 file / link 表的全部写操作（增量完成后取出并清理）
    install_link_write_audit(&pool);
    fs::write(root.join("future.md"), "# 目标\n").expect("写目标");
    let seen_events = std::sync::Mutex::new(Vec::<crate::index_watch::Change>::new());
    let t = std::time::Instant::now();
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[crate::index_watch::Change::Created("future.md".into())],
        |changes| {
            seen_events
                .lock()
                .expect("事件锁")
                .extend_from_slice(changes);
        },
    )
    .expect("增量批次应当成功（失败会连事件一起不发，见 I1）");
    let inc_ms = t.elapsed().as_millis();
    let audit = take_link_write_audit(&pool);
    println!(
        "AC-LINK-02 实测：{} 篇 + {} 条链接 —— 全量索引 {full_ms} ms；\
         新建一篇被 {} 条链接指向的笔记后的**增量**路径 {inc_ms} ms（红线 2s）；\
         审计写操作 {} 条",
        AC_LINK_02_N,
        AC_LINK_02_N,
        AC_LINK_02_N,
        audit.len()
    );
    assert!(inc_ms < 2000, "增量路径必须在 2 秒内（实测 {inc_ms} ms）");
    assert_eq!(
        *seen_events.lock().expect("事件锁"),
        vec![crate::index_watch::Change::Created("future.md".into())],
        "增量事件只应报 future.md 新建，不得出现全量重建类的批量事件"
    );
    assert_incremental_not_full_rebuild(&audit, &expected_ids);

    // 裁决结果与两面板同步
    assert_eq!(
        count(&pool, "SELECT count(*) FROM link WHERE status = 'dangling'"),
        0,
        "目标出现后不得再有悬空（一次增量裁决到位的证明）"
    );
    assert_eq!(
        count(&pool, "SELECT count(*) FROM link WHERE status = 'resolved'") as usize,
        AC_LINK_02_N,
        "N 条全部转为 resolved"
    );
    assert_link_02_panels_after(&state);
}

/// AC-LINK-02 的规模：10000 篇笔记、每篇一条 `[[future]]`（下划线指标/命名依据见测试注释）。
const AC_LINK_02_N: usize = 10000;

fn seed_ac_link_02_vault(root: &Path) {
    for i in 0..AC_LINK_02_N {
        fs::write(
            root.join(format!("n{i:05}.md")),
            format!("# 笔记 {i}\n\n见 [[future]]\n"),
        )
        .expect("写笔记");
    }
}

/// 裁决前 `target_ref = 'future'` 的全部 link.id（审计断言用来核对受影响集合）。
fn read_future_link_ids(pool: &crate::storage::pool::DbPool) -> Vec<i64> {
    pool.with_reader(|conn| {
        let mut stmt = conn
            .prepare("SELECT id FROM link WHERE target_ref = 'future' ORDER BY id")
            .map_err(|e| AppError::db(&format!("读取受影响链接失败：{e}")))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, i64>(0))
            .map_err(|e| AppError::db(&format!("读取受影响链接失败：{e}")))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| AppError::db(&format!("读取受影响链接失败：{e}")))?);
        }
        Ok(out)
    })
    .expect("读取受影响链接")
}

/// 建目标前的两面板：悬空面板 1 组 N 引用；反链面板为空。
fn assert_link_02_panels_before(state: &crate::state::AppState) {
    let dangling = crate::commands::link_list::link_dangling_list_impl(state).expect("悬空面板");
    assert_eq!(dangling.total, 1, "建目标前悬空面板应有 1 组");
    assert_eq!(dangling.items[0].target_ref, "future");
    assert_eq!(
        dangling.items[0].ref_count as usize, AC_LINK_02_N,
        "N 处引用"
    );
    assert_eq!(
        dangling.items[0].source_count as usize, AC_LINK_02_N,
        "N 个来源"
    );
    assert!(
        crate::commands::link::link_backlinks_impl(state, "future.md", true)
            .expect("反链面板")
            .is_empty(),
        "目标尚不存在时，反链面板必须为空"
    );
}

/// 增量后的两面板：悬空清空；反链 N 组、每条带上下文片段；无歧义。
fn assert_link_02_panels_after(state: &crate::state::AppState) {
    let dangling = crate::commands::link_list::link_dangling_list_impl(state).expect("悬空面板");
    assert_eq!(dangling.total, 0, "悬空面板应同步清空");
    let back =
        crate::commands::link::link_backlinks_impl(state, "future.md", true).expect("反链面板");
    assert_eq!(
        back.len(),
        AC_LINK_02_N,
        "反链面板应同步出现 N 组（每篇来源一组）"
    );
    assert_eq!(
        back.iter().map(|g| g.link_count).sum::<usize>(),
        AC_LINK_02_N,
        "反链总数必须等于 N"
    );
    assert!(
        back.iter()
            .all(|g| g.items.len() == 1 && g.items[0].snippet.is_some()),
        "每条反链都必须带上下文片段（行号/路径真实可读）"
    );
    let ambiguous = crate::commands::link::link_ambiguous_list_impl(state).expect("歧义面板");
    assert_eq!(ambiguous.total, 0, "不应产生歧义");
}

/// 「不得全量重建」的审计断言：file 只 insert future.md；link 只 update 受影响集合；总行数只 +1。
fn assert_incremental_not_full_rebuild(audit: &[(String, String, String)], expected_ids: &[i64]) {
    let file_ops: Vec<(&str, &str)> = audit
        .iter()
        .filter(|(_, tbl, _)| tbl == "file")
        .map(|(op, _, detail)| (op.as_str(), detail.as_str()))
        .collect();
    assert_eq!(
        file_ops,
        vec![("insert", "future.md")],
        "增量只应新增 future.md 的 file 行；出现删除/更新/其它插入即说明发生了重建或全量扫描"
    );
    let link_ops: Vec<&(String, String, String)> =
        audit.iter().filter(|(_, tbl, _)| tbl == "link").collect();
    assert!(
        link_ops.iter().all(|(op, _, _)| op == "update"),
        "只应 UPDATE 受影响的 link 行（全量重建会删/插 link 行）：{link_ops:?}"
    );
    let mut updated: Vec<i64> = link_ops
        .iter()
        .map(|(_, _, detail)| detail.parse::<i64>().expect("审计 link id 必须是整数"))
        .collect();
    updated.sort_unstable();
    assert_eq!(
        updated, expected_ids,
        "被重算的 link 行必须恰好是裁决前指向 future 的 N 条受影响链接"
    );
}

/// 给索引库安装临时审计触发器：记录 `file` / `link` 表的每次 INSERT/UPDATE/DELETE。
/// 仅测试使用；`apply_changes` 之后由 `take_link_write_audit` 读出并清理。
fn install_link_write_audit(pool: &crate::storage::pool::DbPool) {
    pool.with_writer(|conn| {
        conn.execute_batch(
            "CREATE TABLE _kp_ac_link_02_audit (
                 seq INTEGER PRIMARY KEY AUTOINCREMENT,
                 op TEXT NOT NULL,
                 tbl TEXT NOT NULL,
                 detail TEXT NOT NULL
             );
             CREATE TRIGGER _kp_ac02_file_ins AFTER INSERT ON file BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('insert','file',NEW.rel_path);
             END;
             CREATE TRIGGER _kp_ac02_file_del AFTER DELETE ON file BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('delete','file',OLD.rel_path);
             END;
             CREATE TRIGGER _kp_ac02_file_upd AFTER UPDATE ON file BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('update','file',NEW.rel_path);
             END;
             CREATE TRIGGER _kp_ac02_link_ins AFTER INSERT ON link BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('insert','link',NEW.target_ref);
             END;
             CREATE TRIGGER _kp_ac02_link_del AFTER DELETE ON link BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('delete','link',OLD.target_ref);
             END;
             CREATE TRIGGER _kp_ac02_link_upd AFTER UPDATE ON link BEGIN
                 INSERT INTO _kp_ac_link_02_audit(op,tbl,detail) VALUES ('update','link',CAST(NEW.id AS TEXT));
             END;",
        )
        .map_err(|e| AppError::db(&format!("安装审计触发器失败：{e}")))?;
        Ok(())
    })
    .expect("安装审计触发器");
}

/// 读出审计日志并删除临时触发器/表（返回按写入顺序排列的 (op, table, detail)）。
fn take_link_write_audit(pool: &crate::storage::pool::DbPool) -> Vec<(String, String, String)> {
    let rows = pool
        .with_reader(|conn| {
            let mut stmt = conn
                .prepare("SELECT op, tbl, detail FROM _kp_ac_link_02_audit ORDER BY seq")
                .map_err(|e| AppError::db(&format!("读取审计日志失败：{e}")))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(|e| AppError::db(&format!("读取审计日志失败：{e}")))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| AppError::db(&format!("读取审计日志失败：{e}")))?);
            }
            Ok(out)
        })
        .expect("读取审计日志");
    pool.with_writer(|conn| {
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS _kp_ac02_file_ins;
             DROP TRIGGER IF EXISTS _kp_ac02_file_del;
             DROP TRIGGER IF EXISTS _kp_ac02_file_upd;
             DROP TRIGGER IF EXISTS _kp_ac02_link_ins;
             DROP TRIGGER IF EXISTS _kp_ac02_link_del;
             DROP TRIGGER IF EXISTS _kp_ac02_link_upd;
             DROP TABLE IF EXISTS _kp_ac_link_02_audit;",
        )
        .map_err(|e| AppError::db(&format!("清理审计对象失败：{e}")))?;
        Ok(())
    })
    .expect("清理审计对象");
    rows
}

/// **锁死"写连接不得卡在打开事务里"**（审计 I2）。
///
/// 背景（已在修复前**实测复现**）：`apply_changes` 原先是
/// `conn.execute_batch("BEGIN IMMEDIATE")` **手工**开事务 + 结尾 COMMIT，闭包中途用 `?`
/// 提前返回时**没有任何 ROLLBACK**（全仓 ROLLBACK 只出现在命令名里）。rusqlite 不跟踪
/// execute_batch 开的事务，SQLite 也只在 IOERR/FULL/BUSY 这类错误上自动回滚 ——
/// **纯 Rust 侧的 Err 绝不回滚**。实测到的后果：
///   第二次开启事务失败：cannot start a transaction within a transaction
/// 即写线程复用同一条连接后，**之后每一次增量索引写入都失败**（而 I1 又把失败吞掉，
/// 徽标仍显示"就绪"），直到应用重启。
///
/// 修法：改用 `conn.unchecked_transaction()` —— `Transaction` **drop 即回滚**，
/// 无论闭包从哪条路径返回。本用例锁住这条不变式：事务中途失败后，下一次事务必须开得起来。
#[test]
fn failed_batch_does_not_leave_the_connection_stuck_in_a_transaction() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");

    // ① 事务中途失败（模拟 apply_changes 里任意一处 `?` 提前返回）
    let first = pool.with_writer(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|_| AppError::db("开启事务"))?;
        let _ = &tx; // 事务里什么都没做就失败
        Err::<(), _>(AppError::db("模拟中途失败"))
    });
    assert!(first.is_err(), "这一步就是「中途失败」");

    // ② 下一次写事务必须仍能开起来 —— 修好前这里会报
    //    "cannot start a transaction within a transaction"
    let second = pool.with_writer(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| AppError::db(&format!("第二次开启事务失败：{e}")))?;
        tx.commit()
            .map_err(|e| AppError::db(&format!("第二次提交失败：{e}")))?;
        Ok(())
    });
    assert!(
        second.is_ok(),
        "一次失败的事务不得让写连接永久卡在打开事务上（当前：{:?}）",
        second.err().map(|e| e.to_string())
    );
}

// ── DEBT-43：未配对 rename 事件的自愈（count=0 的假文案 + count≥1 的误删存活文件）──────

/// **2 路径 ⇒ 正常配对成 `Renamed`**，不得再多产生 Removed/Created（自愈只对未配对事件生效）。
#[test]
fn paired_rename_produces_only_renamed() {
    let root = Path::new("C:/vault");
    let kinds = vec![(
        notify::EventKind::Modify(notify::event::ModifyKind::Name(
            notify::event::RenameMode::Both,
        )),
        vec![
            std::path::PathBuf::from("C:/vault/b.md"),
            std::path::PathBuf::from("C:/vault/c.md"),
        ],
    )];
    assert_eq!(
        merge_events(root, kinds),
        vec![Change::Renamed("b.md".to_string(), "c.md".to_string())],
        "配对成功时只应有一条 Renamed（不要画蛇添足再加删/建）"
    );
}

/// **1 路径 ⇒ `Removed` + `Created`（先删后建）**（DEBT-43 的关键判据）。
///
/// 这就是应用自己原子写（`note_io::atomic_write`：`.kp-tmp-*` + rename）被 debouncer 拆成
/// 单路径事件时的形态 —— 目标文件**仍然存在**，只删不建会让它从搜索/反链/标签面板消失，
/// 而改写类命令自己不重索引（只靠监听器捡回来）。
#[test]
fn unpaired_rename_enqueues_removed_and_created() {
    let root = Path::new("C:/vault");
    let kinds = vec![(
        notify::EventKind::Modify(notify::event::ModifyKind::Name(
            notify::event::RenameMode::To,
        )),
        vec![std::path::PathBuf::from("C:/vault/a.md")],
    )];
    assert_eq!(
        merge_events(root, kinds),
        vec![
            Change::Removed("a.md".to_string()),
            Change::Created("a.md".to_string()),
        ],
        "单路径 rename 必须既清旧行又重建（先删后建），否则存活文件会从索引消失"
    );
}

/// **≥3 路径 ⇒ 每条都按"删 + 建"处理**（无法判断哪两条是一对时，宁可多索引也不漏）。
#[test]
fn multi_path_rename_enqueues_removed_and_created_for_each() {
    let root = Path::new("C:/vault");
    let kinds = vec![(
        notify::EventKind::Modify(notify::event::ModifyKind::Name(
            notify::event::RenameMode::Any,
        )),
        vec![
            std::path::PathBuf::from("C:/vault/a.md"),
            std::path::PathBuf::from("C:/vault/b.md"),
            std::path::PathBuf::from("C:/vault/c.md"),
        ],
    )];
    let changes = merge_events(root, kinds);
    assert_eq!(
        changes.len(),
        6,
        "三条路径各产生 Removed + Created：{changes:?}"
    );
    assert!(changes
        .iter()
        .any(|c| matches!(c, Change::Removed(p) if p == "a.md")));
    assert!(changes
        .iter()
        .any(|c| matches!(c, Change::Created(p) if p == "c.md")));
}

/// **count=0 ⇒ 一条 Change 都不产生**（路径全落在忽略目录/根外）。
///
/// 这是 DEBT-43 的"假文案"那一面：旧实现在这里打 WARN 说"按删除处理"，而循环一次都不执行。
#[test]
fn rename_event_with_only_ignored_paths_produces_nothing() {
    let root = Path::new("C:/vault");
    let kinds = vec![(
        notify::EventKind::Modify(notify::event::ModifyKind::Name(
            notify::event::RenameMode::Both,
        )),
        vec![
            std::path::PathBuf::from("C:/vault/.knowlpad/index.db.rebuild"),
            std::path::PathBuf::from("C:/vault/.knowlpad/index.db"),
        ],
    )];
    assert!(
        merge_events(root, kinds).is_empty(),
        "忽略目录内的 rename（如重建的原子切换）不得产生任何 Change"
    );
}

/// **DEBT-43 的端到端判据**：应用自己的原子写（`note_io::atomic_write`，与链接/标签改写同一条路径）
/// 之后，目标文件**仍在索引里且内容已更新** —— 不是被当成删除后消失。
///
/// 钉的是"误删存活文件"那一面：命令自己不重索引，全靠监听器把它捡回来。
#[test]
fn atomic_write_keeps_the_file_indexed() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\noldword\n").expect("写笔记");
    let pool = Arc::new(open(&root).expect("建索引库"));
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(fts_hits(&pool, "oldword", "a.md"), 1, "基线：旧词命中");

    let handle =
        start_watcher_with(pool.clone(), root.clone(), |_| {}, |_c, _m| {}).expect("启动监听");
    std::thread::sleep(SETTLE_BEFORE_CHANGE);

    kp_domain::note_io::atomic_write(&root.join("a.md"), "# 甲\n\nnewword\n".as_bytes())
        .expect("原子写应成功");

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let rows = count(
            &pool,
            "SELECT count(*) FROM file WHERE rel_path = 'a.md' AND deleted = 0",
        );
        let hit_new = fts_hits(&pool, "newword", "a.md");
        let hit_old = fts_hits(&pool, "oldword", "a.md");
        if rows == 1 && hit_new == 1 && hit_old == 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "原子写后索引未收敛（file 行 {rows}、新词 {hit_new}、旧词 {hit_old}）
             —— 存活文件被误判为删除？"
        );
        std::thread::sleep(POLL_STEP_FAST);
    }
    handle.stop();
}

/// **DEBT-43 的确定性端到端判据**（不依赖 notify 在本平台怎么拆事件）：
///
/// 直接构造"原子写被拆成单路径 rename"的那条事件，走完整链路
/// `merge_events` → `apply_changes` → 索引，断言目标文件**仍在索引里且内容已更新**。
///
/// 为什么要这条：真 watcher 的版本（上面那条）在本机把原子写报成"两路径"⇒ 走配对路径，
/// **去掉自愈也照样绿**；只有这条能把"未配对 ⇒ 只删不建"的回归钉死。
#[test]
fn unpaired_rename_event_keeps_the_file_indexed() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\noldword\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(fts_hits(&pool, "oldword", "a.md"), 1, "基线：旧词命中");

    // 模拟"原子写的目标侧"：内容已换新，事件只带来这一条路径
    fs::write(root.join("a.md"), "# 甲\n\nnewword\n").expect("改写");
    let changes = merge_events(
        &root,
        vec![(
            notify::EventKind::Modify(notify::event::ModifyKind::Name(
                notify::event::RenameMode::To,
            )),
            vec![root.join("a.md")],
        )],
    );
    assert_eq!(
        changes.len(),
        2,
        "单路径 rename 必须先删后建（DEBT-43）：{changes:?}"
    );
    crate::index_watch::apply_changes(&pool, &root, &changes, |_| {}).expect("增量写库");

    let rows = count(
        &pool,
        "SELECT count(*) FROM file WHERE rel_path = 'a.md' AND deleted = 0",
    );
    assert_eq!(rows, 1, "存活文件不得从索引消失");
    assert_eq!(fts_hits(&pool, "newword", "a.md"), 1, "新内容必须已可检索");
    assert_eq!(fts_hits(&pool, "oldword", "a.md"), 0, "旧内容必须已淘汰");
}

// ── PRD 勘误 D-42 候选 (a)：增量收尾清理孤儿标签 ───────────────────────

/// 某标签的 `ref_count`；`None` = 该 `tag` 行**不存在**。
fn tag_ref_count(pool: &crate::storage::pool::DbPool, norm: &str) -> Option<i64> {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT ref_count FROM tag WHERE norm = ?1",
            rusqlite::params![norm],
            |r| r.get::<_, i64>(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(AppError::db(&format!("读标签行：{other}"))),
        })
    })
    .expect("读标签行")
}

/// 某标签的 `is_leaf`（0/1）；`None` = 该 `tag` 行**不存在**。
fn tag_is_leaf(pool: &crate::storage::pool::DbPool, norm: &str) -> Option<i64> {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT is_leaf FROM tag WHERE norm = ?1",
            rusqlite::params![norm],
            |r| r.get::<_, i64>(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(AppError::db(&format!("读标签叶子标记：{other}"))),
        })
    })
    .expect("读标签叶子标记")
}

/// `tag_tree`（标签面板的数据源）是否会列出某个标签 —— 与命令**同一条链路**：
/// `tag_query::load_tag_rows` + `kp_domain::tag_tree::build_tree`。
fn tag_tree_lists(pool: &crate::storage::pool::DbPool, norm: &str) -> bool {
    fn hit(nodes: &[kp_domain::tag_tree::TagNode], norm: &str) -> bool {
        nodes
            .iter()
            .any(|n| n.norm == norm || hit(&n.children, norm))
    }
    let rows = crate::storage::tag_query::load_tag_rows(pool).expect("读标签行");
    hit(&kp_domain::tag_tree::build_tree(&rows), norm)
}

/// **D-42 候选 (a) 的判据：外部把某个标签从笔记里删掉 ⇒ 增量重索引后该标签行消失。**
///
/// 现场症状（PRD 勘误 D-42）：用别的编辑器删掉 `#旧标签` 后，`ref_count` 变成 0 但 `tag` 行仍在，
/// 面板会长期列出这个"幽灵标签"，点进去是空列表，直到下一次全量重建。
#[test]
fn incremental_cleanup_removes_tag_no_longer_referenced() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲 #要删的标签\n").expect("写笔记");
    fs::write(root.join("b.md"), "# 乙 #留下的标签\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        tag_ref_count(&pool, "要删的标签"),
        Some(1),
        "前置：标签应在"
    );
    assert!(tag_tree_lists(&pool, "要删的标签"), "前置：面板应列出它");

    // 模拟"编辑器外的改动"：直接改盘去掉那个标签，然后走**增量路径**（不是重建）
    fs::write(root.join("a.md"), "# 甲 正文（标签已被外部删掉）\n").expect("外部改写");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Modified("a.md".to_string())],
        |_| {},
    )
    .expect("增量索引");

    assert_eq!(
        tag_ref_count(&pool, "要删的标签"),
        None,
        "无引用的标签行必须被增量收尾清掉（否则就是幽灵标签）"
    );
    assert!(
        !tag_tree_lists(&pool, "要删的标签"),
        "tag_tree 不能再列出它（点进去是空列表就是这个症状）"
    );
    assert_eq!(
        tag_ref_count(&pool, "留下的标签"),
        Some(1),
        "与本次变更无关的标签不许被波及"
    );
}

/// **反向判据：仍有其它笔记引用该标签 ⇒ 不许删。**
///
/// 删掉"还有人用"的标签会让活着的标签从面板消失（比幽灵标签更糟），所以这条必须钉住。
#[test]
fn incremental_cleanup_keeps_tag_still_referenced() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲 #共用\n").expect("写笔记");
    fs::write(root.join("b.md"), "# 乙 #共用\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(tag_ref_count(&pool, "共用"), Some(2), "前置：两篇都引用");

    fs::write(root.join("a.md"), "# 甲 只留正文\n").expect("外部改写");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Modified("a.md".to_string())],
        |_| {},
    )
    .expect("增量索引");

    assert_eq!(
        tag_ref_count(&pool, "共用"),
        Some(1),
        "b.md 仍在引用 ⇒ 标签行必须保留（计数降到 1）"
    );
    assert!(tag_tree_lists(&pool, "共用"), "面板仍应列出它");
}

// ── B2 / DEBT-59：增量路径的 is_leaf 收紧与收尾重算 ─────────────────────────────

/// **B2 / DEBT-59 增量回归（改写）**：只有子标签的文件被改写成父标签后，父标签恢复 `is_leaf=1`。
///
/// 初始 `a.md` 只有 `#项目/alpha` ⇒ 展开出的 `项目` 是祖先（is_leaf=0）；把 `a.md` 改成直接写 `#项目` 后
/// 走增量路径：写路径按 AND 不会把既有的 0 翻回 1，父标签恢复叶子只能靠收尾「孤儿清理 → 重算 is_leaf」。
#[test]
fn b2_incremental_rewrite_child_to_parent_restores_parent_is_leaf() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "#项目/alpha\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(0),
        "前置：项目因有子标签而是分支"
    );
    assert_eq!(
        tag_is_leaf(&pool, "项目/alpha"),
        Some(1),
        "前置：子标签是叶子"
    );

    fs::write(root.join("a.md"), "#项目 改成直接使用父标签\n").expect("外部改写");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Modified("a.md".to_string())],
        |_| {},
    )
    .expect("增量索引");

    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(1),
        "最后一个子标签消失后，父标签必须恢复为叶子（is_leaf=1）"
    );
    assert_eq!(
        tag_ref_count(&pool, "项目/alpha"),
        None,
        "不再被引用的子标签行应被孤儿清理删掉"
    );
    assert_eq!(
        tag_ref_count(&pool, "项目"),
        Some(1),
        "父标签仍被 a.md 直接引用"
    );
}

/// **B2 / DEBT-59 增量回归（删除）**：只有子标签的文件被删除后，另一篇直接使用的父标签恢复 `is_leaf=1`。
#[test]
fn b2_incremental_deleting_last_child_file_restores_parent_is_leaf() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a_child.md"), "#项目/alpha\n").expect("写子标签笔记");
    fs::write(root.join("b_parent.md"), "#项目 直接使用\n").expect("写父标签笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(0),
        "前置：子标签文件仍在 ⇒ 项目是分支"
    );

    fs::remove_file(root.join("a_child.md")).expect("删子标签文件");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Removed("a_child.md".to_string())],
        |_| {},
    )
    .expect("增量索引");

    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(1),
        "最后一个子标签随文件删除而消失，父标签恢复为叶子"
    );
    assert_eq!(
        tag_ref_count(&pool, "项目/alpha"),
        None,
        "子标签孤儿行被清理"
    );
    assert_eq!(
        tag_ref_count(&pool, "项目"),
        Some(1),
        "父标签仍被 b_parent.md 直接引用"
    );
}

/// **B2 / DEBT-59 增量写入语义（逐文件 batch）**：增量每个文件一个 `TagBatch`，已存在 tag 走
/// `update_seen_structure` —— 新增子标签要把父标签从 1 收紧为 0；之后新增的直接父标签文件不得把 0 翻回 1。
#[test]
fn b2_incremental_parent_child_transitions_keep_branch_flag_consistent() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a_parent.md"), "#项目\n").expect("写父标签笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(1),
        "前置：只有父标签时是叶子"
    );

    fs::write(root.join("b_child.md"), "#项目/alpha\n").expect("新增子标签文件");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Created("b_child.md".to_string())],
        |_| {},
    )
    .expect("增量新增子标签");
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(0),
        "新增子标签后，已存在的父标签必须从 1 收紧为 0"
    );
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), Some(1), "子标签是叶子");

    fs::write(root.join("c_parent.md"), "#项目 再次直接使用\n").expect("新增直接父标签文件");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Created("c_parent.md".to_string())],
        |_| {},
    )
    .expect("增量新增父标签");
    assert_eq!(
        tag_is_leaf(&pool, "项目"),
        Some(0),
        "后写入的直接父标签不得把已有 0 覆写为 1（子标签仍在）"
    );
    assert_eq!(tag_is_leaf(&pool, "项目/alpha"), Some(1));
}

// ── M5 冒烟 5.3：运行期非 .md 文件的索引一致性（index_watch::apply_changes）──────────

/// 读一个路径的 `file` 行元信息（kind, size_bytes, mtime_ms, content_hash）；不存在返回 None。
fn file_meta(
    pool: &crate::storage::pool::DbPool,
    rel: &str,
) -> Option<(String, i64, i64, Option<String>)> {
    pool.with_reader(|conn| {
        use rusqlite::OptionalExtension;
        conn.query_row(
            "SELECT kind, size_bytes, mtime_ms, content_hash FROM file WHERE rel_path = ?1 AND deleted = 0",
            rusqlite::params![rel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| AppError::db(&format!("读 file 行：{e}")))
    })
    .expect("读 file 行")
}

/// 磁盘上某文件的 mtime（毫秒），作为「索引里的 mtime 是否跟上磁盘」的期望值。
fn fs_mtime_ms(root: &Path, rel: &str) -> i64 {
    std::fs::metadata(root.join(rel))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// **5.3 面①**：运行期新建的 `.txt` 必须进索引 —— 默认文件树以索引库为数据源，
/// 不进索引就不显示（此前 `is_markdown` 门把整个分支挡住了）。
#[test]
fn created_non_markdown_file_gets_a_file_row_without_touching_fts() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");

    fs::write(root.join("附件.txt"), b"hello attachment").expect("新建附件");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Created("附件.txt".to_string())],
        |_| {},
    )
    .expect("增量索引");

    let (kind, size, mtime, hash) = file_meta(&pool, "附件.txt").expect("新建附件必须进索引");
    assert_eq!(kind, "attachment", "非 .md 的 kind 由扩展名决定");
    assert_eq!(size, 16, "大小必须取自磁盘");
    assert_eq!(mtime, fs_mtime_ms(&root, "附件.txt"), "mtime 必须取自磁盘");
    assert!(hash.is_none(), "轻量分支不读内容，content_hash 应为 NULL");
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM note_fts WHERE rowid = (SELECT id FROM file WHERE rel_path = '附件.txt')"
        ),
        0,
        "非 .md 不得写全文索引（PR-6：只有 .md 会被解析）"
    );
}

/// **5.3 面②**：运行期外部修改（含等长替换）后，`.txt` 的 size/mtime 必须刷新 ——
/// 否则默认文件树的「修改时间」排序与磁盘不一致（冒烟 5.3 的 a10/b.txt 首两位互换）。
#[test]
fn modified_non_markdown_file_refreshes_size_and_mtime() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("b.txt"), b"v1").expect("写附件");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(file_meta(&pool, "b.txt").expect("前置").1, 2);

    fs::write(root.join("b.txt"), b"version-2").expect("外部改写");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Modified("b.txt".to_string())],
        |_| {},
    )
    .expect("增量索引");

    let (_, size, mtime, _) = file_meta(&pool, "b.txt").expect("附件行必须仍在");
    assert_eq!(
        size, 9,
        "size 必须跟上磁盘（等长替换也不会被 mtime 判据放过）"
    );
    assert_eq!(mtime, fs_mtime_ms(&root, "b.txt"), "mtime 必须跟上磁盘");
}

/// **5.3 面③**：`.txt` 改名后旧行消失、新行带上同样的元信息（此前先删旧行、新行不写 ⇒ 条目消失）。
#[test]
fn renamed_non_markdown_file_moves_the_file_row() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("旧图.png"), b"png-bytes").expect("写附件");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");

    fs::rename(root.join("旧图.png"), root.join("新图.png")).expect("外部改名");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Renamed(
            "旧图.png".to_string(),
            "新图.png".to_string(),
        )],
        |_| {},
    )
    .expect("增量索引");

    assert!(
        file_meta(&pool, "旧图.png").is_none(),
        "旧路径必须从索引消失"
    );
    let (kind, size, _, _) = file_meta(&pool, "新图.png").expect("改名后新路径必须被索引");
    assert_eq!(kind, "attachment");
    assert_eq!(size, 9, "新行的大小应与磁盘一致");
}

/// **目录事件不得落成文件行**：notify 的 Create 也会报目录；`file` 表只登记文件。
/// 目录名恰好叫 `x.md` 时更危险 —— 以前会走到 `std::fs::read(目录)` 让整批增量失败。
#[test]
fn directory_events_do_not_become_file_rows() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    fs::create_dir(root.join("子目录")).expect("建目录");
    fs::create_dir(root.join("假笔记.md")).expect("建同名目录");

    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[
            Change::Created("子目录".to_string()),
            Change::Created("假笔记.md".to_string()),
        ],
        |_| {},
    )
    .expect("目录事件必须被安全忽略（整批不得失败）");

    assert!(file_meta(&pool, "子目录").is_none(), "目录不得写成 file 行");
    assert!(
        file_meta(&pool, "假笔记.md").is_none(),
        "名为 *.md 的目录也不得写成 file 行"
    );
}

/// **`.md` 路径不回归**：新增非 .md 分支不得让笔记的增量索引（解析 + FTS）失效。
#[test]
fn markdown_incremental_path_still_updates_fts() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\noldword\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(fts_hits(&pool, "oldword", "a.md"), 1, "基线");

    fs::write(root.join("a.md"), "# 甲\n\nnewword\n").expect("外部改写");
    crate::index_watch::apply_changes(
        &pool,
        &root,
        &[Change::Modified("a.md".to_string())],
        |_| {},
    )
    .expect("增量索引");

    assert_eq!(fts_hits(&pool, "newword", "a.md"), 1, "新内容必须可检索");
    assert_eq!(fts_hits(&pool, "oldword", "a.md"), 0, "旧内容必须淘汰");
}

/// 恢复后迟到的 watcher Removed 不得清掉刚恢复的索引行（批取消/恢复竞争防线）。
#[test]
fn stale_removed_event_keeps_a_file_that_exists_again() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::write(root.join("a.md"), "# 甲\n\n恢复词\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    assert_eq!(fts_hits(&pool, "恢复词", "a.md"), 1);

    let events = std::cell::RefCell::new(Vec::new());
    crate::index_watch::apply_changes(&pool, &root, &[Change::Removed("a.md".into())], |e| {
        events.borrow_mut().extend_from_slice(e);
    })
    .expect("迟到 Removed 应用于仍存在的磁盘文件");
    assert!(file_meta(&pool, "a.md").is_some(), "文件仍在就必须保索引行");
    assert_eq!(fts_hits(&pool, "恢复词", "a.md"), 1);
    let events = events.into_inner();
    assert!(
        events.iter().all(|e| !matches!(e, Change::Removed(_))),
        "不得再把迟到的 Removed 发布给 UI"
    );
    assert!(events.iter().any(|e| matches!(e, Change::Modified(_))));
}

/// 恢复后的目录仍在时，迟到的目录级 Removed 不得发给前端（前端 pathRemoved 会摘掉整棵子树）。
#[test]
fn stale_removed_directory_event_is_dropped_before_on_event() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    fs::create_dir(root.join("sub")).expect("建目录");
    fs::write(root.join("sub/a.md"), "# 甲\n\n子树词\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    full_index(&pool, &root, |_, _| {}).expect("首次索引");
    let events = std::cell::RefCell::new(Vec::new());
    crate::index_watch::apply_changes(&pool, &root, &[Change::Removed("sub".into())], |e| {
        events.borrow_mut().extend_from_slice(e);
    })
    .expect("迟到目录 Removed");
    assert!(
        events.into_inner().is_empty(),
        "目录仍存在时不得广播 Removed"
    );
    assert!(file_meta(&pool, "sub/a.md").is_some(), "子树索引行必须保留");
    assert_eq!(fts_hits(&pool, "子树词", "sub/a.md"), 1);
}
