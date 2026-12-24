//! 可取消批删除的活动作业注册表与取消/提交互斥闸（从 trash_batch 拆出，CODE-11）。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Gate {
    #[default]
    Open,
    Cancelling,
    Sealed,
}

#[derive(Debug, Default)]
pub(crate) struct BatchOp {
    pub(crate) cancelled: AtomicBool,
    pub(crate) finished: AtomicBool,
    pub(crate) failure: Mutex<Option<String>>,
    gate: Mutex<Gate>,
}

impl BatchOp {
    /// 提交闸：取消与「开始不可逆提交」二者只能一个先成功。
    pub(crate) fn seal_for_commit(&self) -> bool {
        let mut g = lock(&self.gate);
        if *g == Gate::Open {
            *g = Gate::Sealed;
            true
        } else {
            false
        }
    }

    pub(crate) fn begin_cancel(&self) -> bool {
        let mut g = lock(&self.gate);
        match *g {
            Gate::Open => {
                *g = Gate::Cancelling;
                self.cancelled.store(true, Ordering::Release);
                true
            }
            Gate::Cancelling => true,
            Gate::Sealed => false,
        }
    }
}

pub(crate) fn active() -> &'static Mutex<HashMap<String, Arc<BatchOp>>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, Arc<BatchOp>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
