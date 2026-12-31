//! AppState 的单元测试（从 state.rs 内联模块搬出：CODE-11 的警告预算已满，
//! 而 `_tests.rs` 这类测试文件本身是豁免的 —— 与 index_watch_tests.rs / error_tests.rs 同一约定）。

use super::*;

fn temp_pool() -> (tempfile::TempDir, Arc<DbPool>) {
    let dir = tempfile::tempdir().expect("临时目录应可创建");
    let pool = crate::storage::global::open(dir.path()).expect("打开全局库应成功");
    (dir, Arc::new(pool))
}

#[test]
fn index_db_handle_is_settable_and_clearable() {
    let state = AppState::new();
    assert!(state.index_db().is_none(), "初始应为空");
    let (_dir, pool) = temp_pool();
    state.set_index_db(Some(Arc::clone(&pool)));
    assert!(state.index_db().is_some(), "设置后应可读取");
    state.set_index_db(None);
    assert!(state.index_db().is_none(), "清除后应为空");
}

/// SEC-03 / 勘误 D-46：最近一次索引的警告是**覆盖式**状态（只反映本轮），且必须能清空
/// （打开新 Vault / 关闭 Vault / 重建取消时都会清）。
#[test]
fn index_warnings_are_replaceable_and_clearable() {
    let state = AppState::new();
    assert!(state.index_warnings().is_empty(), "初始应无警告");
    state.set_index_warnings(vec!["skip-timeout:超长单行.md".to_string()]);
    assert_eq!(
        state.index_warnings(),
        vec!["skip-timeout:超长单行.md".to_string()]
    );
    // 覆盖而不是追加：只保留本轮结果
    state.set_index_warnings(vec!["skip-oversize:巨大笔记.md".to_string()]);
    assert_eq!(
        state.index_warnings(),
        vec!["skip-oversize:巨大笔记.md".to_string()]
    );
    state.set_index_warnings(Vec::new());
    assert!(state.index_warnings().is_empty(), "必须能清空");
}

/// DEBT-50：手动重建与自动对账共用的入口锁必须真正串行化，不能只写注释。
#[test]
fn index_run_gate_serializes_concurrent_workers() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let state = Arc::new(AppState::new());
    let active = Arc::new(AtomicUsize::new(0));
    let max = Arc::new(AtomicUsize::new(0));
    let mut joins = Vec::new();
    for _ in 0..4 {
        let (s, a, m) = (Arc::clone(&state), Arc::clone(&active), Arc::clone(&max));
        joins.push(std::thread::spawn(move || {
            let _guard = s.lock_index_run();
            let now = a.fetch_add(1, Ordering::SeqCst) + 1;
            m.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(15));
            a.fetch_sub(1, Ordering::SeqCst);
        }));
    }
    for join in joins {
        join.join().expect("worker 不应 panic");
    }
    assert_eq!(max.load(Ordering::SeqCst), 1, "任意时刻只允许一个索引入口");
}

#[test]
fn global_db_handle_is_settable() {
    let state = AppState::new();
    assert!(state.global_db().is_none());
    let (_dir, pool) = temp_pool();
    state.set_global_db(pool);
    assert!(state.global_db().is_some());
}

/// `index_cancel` 命令体只做 `request_index_cancel()` 并恒返回 Ok(true)；
/// `index_rebuild` 在每轮开始与索引循环里消费该标志。此处直测标志的幂等/一次性语义。
#[test]
fn index_cancel_flag_is_idempotent_and_consumed_once() {
    let state = AppState::new();
    assert!(!state.take_index_cancel(), "初始不应有取消请求");
    state.request_index_cancel();
    state.request_index_cancel();
    assert!(state.take_index_cancel(), "重复请求后仍应可见一次取消");
    assert!(
        !state.take_index_cancel(),
        "消费后必须复位，避免影响下一次索引"
    );
}
