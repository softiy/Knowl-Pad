//! DEBT-41 / D-68 Q8：启动全局库的有界等待与有限重试。
//!
//! 原先一次 `DbPool::open` 可被外部进程占用拖到 r2d2 默认 30s，然后在主线程静默降级。
//! 这里每次连接/锁等待 700ms，最多 3 次（间隔 150ms）⇒ 预算约 2.4s 后给出结论
//! （各步等待可累加，不是严格墙钟硬上界）：成功（含 FR-GLOBAL-01 的损坏重建）
//! 或带原因的非模态降级提示。
use super::global_recovery::{open_with_recovery_bounded, GlobalDb};
use kp_domain::error::AppError;
use std::path::Path;
use std::time::{Duration, Instant};

/// 单次尝试内，连接池等待和 SQLite busy_timeout 共用的上限。
pub const STARTUP_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(700);
pub const STARTUP_MAX_ATTEMPTS: u32 = 3;
pub const STARTUP_RETRY_DELAY: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobalStartupFailure {
    /// 用户可见的中文摘要（经 system_info 给非模态提示）。
    pub reason: String,
    /// 仅写日志的底层 SQLite/r2d2 细节（ERR-04；不带用户数据）。
    pub detail: Option<String>,
    pub attempts: u32,
    pub waited_ms: u128,
}

pub enum GlobalStartupOutcome {
    Ready(GlobalDb),
    Degraded(GlobalStartupFailure),
}

/// SQLite/busy 及 r2d2 连接等待是**暂时占用**，值得有限重试；损坏会走恢复成功，其它错误立即停。
pub(crate) fn is_lock_contention(err: &AppError) -> bool {
    let mut text = err.to_string().to_ascii_lowercase();
    if let Some(detail) = err.log_detail() {
        text.push(' ');
        text.push_str(&detail.to_ascii_lowercase());
    }
    text.contains("locked") || text.contains("busy") || text.contains("timed out")
}

pub fn open_global_startup(config_dir: &Path) -> GlobalStartupOutcome {
    let started = Instant::now();
    let mut last_error: Option<AppError> = None;
    let mut attempts = 0u32;
    for attempt in 1..=STARTUP_MAX_ATTEMPTS {
        attempts = attempt;
        match open_with_recovery_bounded(config_dir, STARTUP_ATTEMPT_TIMEOUT) {
            Ok(db) => return GlobalStartupOutcome::Ready(db),
            Err(err) => {
                let retry = is_lock_contention(&err);
                last_error = Some(err);
                if !retry || attempt == STARTUP_MAX_ATTEMPTS {
                    break;
                }
                std::thread::sleep(STARTUP_RETRY_DELAY);
            }
        }
    }
    let waited_ms = started.elapsed().as_millis();
    let err = last_error.expect("至少会尝试一次");
    GlobalStartupOutcome::Degraded(GlobalStartupFailure {
        reason: err.to_string(),
        detail: err.log_detail().map(str::to_string),
        attempts,
        waited_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::global::db_path;
    use crate::storage::global_recovery::open_with_recovery as create_healthy;
    use rusqlite::Connection;
    use std::fs;

    fn lock_global_db(dir: &Path) -> Connection {
        let db = db_path(dir);
        let c = Connection::open(&db).expect("锁连接");
        c.execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;")
            .expect("加排他锁");
        c
    }

    #[test]
    fn locked_global_db_is_bounded_and_does_not_fake_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let initial = create_healthy(dir.path()).unwrap();
        drop(initial);
        let db = db_path(dir.path());
        let before = fs::read(&db).unwrap();
        let lock = lock_global_db(dir.path());
        let outcome = open_global_startup(dir.path());
        assert!(matches!(outcome, GlobalStartupOutcome::Degraded(_)));
        let GlobalStartupOutcome::Degraded(f) = outcome else {
            unreachable!()
        };
        assert_eq!(f.attempts, STARTUP_MAX_ATTEMPTS);
        assert!(f.waited_ms < 5000, "必须有界，不是 30s：{} ms", f.waited_ms);
        assert!(!f.reason.is_empty());
        assert!(f
            .detail
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase()
            .contains("locked"));
        assert_eq!(fs::read(&db).unwrap(), before, "锁库不得被当作损坏文件改写");
        assert!(
            !dir.path().read_dir().unwrap().any(|e| e
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".corrupt-")),
            "锁库不得产生 .corrupt 备份"
        );
        // 释放锁后可恢复，原先的库没有被破坏。
        lock.execute_batch("ROLLBACK").unwrap();
        drop(lock);
        assert!(matches!(
            open_global_startup(dir.path()),
            GlobalStartupOutcome::Ready(_)
        ));
    }
}
