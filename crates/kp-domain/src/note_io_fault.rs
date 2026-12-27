//! Debug/test-only deterministic IO fault injection for AC-REL-04 (DEBT-33).
//!
//! 只在 `debug_assertions` 构建参与编译；生产 release 没有这个模块，也不读取环境变量/文件。
use std::cell::Cell;
use std::io;

/// 注入点：与 `note_io::atomic_write` 的临时文件 → fsync → rename 三步一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IoFaultPhase {
    Write,
    Sync,
    Rename,
}

thread_local! {
    static NEXT: Cell<Option<IoFaultPhase>> = const { Cell::new(None) };
}

/// 只在当前测试线程，让下一次 atomic_write 的指定阶段失败一次（ENOSPC 等价）。
pub fn arm_next(phase: IoFaultPhase) {
    NEXT.with(|slot| slot.set(Some(phase)));
}

/// 测试失败后清掉未消费的注入，避免污染同一线程上的后续用例。
pub fn clear() {
    NEXT.with(|slot| slot.set(None));
}

pub(crate) fn inject(phase: IoFaultPhase) -> io::Result<()> {
    let hit = NEXT.with(|slot| {
        if slot.get() == Some(phase) {
            slot.set(None);
            true
        } else {
            false
        }
    });
    if hit {
        // 文本只用于调试；`From<io::Error>` 不把这句英文带进用户可见文案。
        Err(io::Error::other("simulated ENOSPC (AC-REL-04)"))
    } else {
        Ok(())
    }
}
