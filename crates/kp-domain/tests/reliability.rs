//! 可靠性测试集（AC-REL-01 的本地等价物）：原子写入在并发读取下绝不产生半截内容。
use kp_domain::note_io::{atomic_write, cleanup_temp_files, TEMP_PREFIX};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// 读取目标；对 Windows 上原子替换的**瞬时缺失**做有界重试。
///
/// 为什么不是放宽断言：Windows 的 MoveFileEx(REPLACE_EXISTING) 是实现层面的
/// 「删除旧目标 → 改名新目标」，并发按路径打开可能瞬时得到 ERROR_FILE_NOT_FOUND
/// （fs_atomic 刻意不对被占用的目标做强占，见其模块注释）。本用例要钉的是
/// **内容原子性**（读到的永远是完整的 A 或 B），不是"打开必然成功"；因此只容忍
/// 瞬时缺失，若目标持续不存在（>100ms）仍判失败，真实缺陷不会被掩盖。
fn read_with_transient_retry(target: &std::path::Path) -> Vec<u8> {
    const RETRIES: usize = 100;
    for attempt in 0..RETRIES {
        match fs::read(target) {
            Ok(data) => return data,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound && attempt + 1 < RETRIES => {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            Err(err) => panic!("读取并发目标失败：{err}"),
        }
    }
    panic!("目标文件持续不存在（超过 100ms），疑似真实缺陷而非 Windows 替换瞬时窗口");
}

#[test]
fn concurrent_readers_never_see_partial_content() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("note.md");
    let a = vec![b'A'; 64 * 1024];
    let b = vec![b'B'; 64 * 1024];
    atomic_write(&target, &a).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let writer = {
        let target = target.clone();
        let stop = stop.clone();
        let a = a.clone();
        let b = b.clone();
        std::thread::spawn(move || {
            let mut i = 0usize;
            let mut failures = 0usize;
            while !stop.load(Ordering::Relaxed) {
                let data = if i.is_multiple_of(2) { &a } else { &b };
                // 写侧允许**偶发**失败并计数：Windows 上 rename 目标被并发打开时
                // 会返回 E_FILE_LOCKED（正是 fs_atomic 刻意设计的行为，旧内容保持完整），
                // 属竞争下的预期语义而非缺陷。**读侧不变量仍然严格**（下方断言）。
                if let Err(err) = atomic_write(&target, data) {
                    failures += 1;
                    if failures <= 3 {
                        eprintln!("写侧偶发失败（第 {failures} 次，属预期竞争语义）：{err}");
                    }
                }
                i += 1;
            }
            // 失败必须是罕见的：若持续失败说明不是竞争而是缺陷
            assert!(
                failures * 20 < i.max(1),
                "写侧失败过多（{failures}/{i}），疑似真实缺陷而非竞争语义"
            );
        })
    };

    for _ in 0..500 {
        let data = read_with_transient_retry(&target);
        assert!(
            data == a || data == b,
            "读到半截内容（{} 字节）",
            data.len()
        );
    }
    stop.store(true, Ordering::Relaxed);
    writer.join().unwrap();

    let leftover = fs::read_dir(dir.path())
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(TEMP_PREFIX)
        })
        .count();
    assert_eq!(leftover, 0, "写入结束后不应残留临时文件");
}

#[test]
fn cleanup_removes_leftovers() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(format!("{TEMP_PREFIX}123-456-789")),
        b"junk",
    )
    .unwrap();
    fs::write(dir.path().join("keep.md"), b"data").unwrap();
    assert_eq!(cleanup_temp_files(dir.path()).unwrap(), 1);
    assert!(dir.path().join("keep.md").exists());
}

// ─────────────────────────────────────────────────────────────────────────────
// AC-REL-01：断电/强杀一致性（M1 DoD 要求）
//
// 做法：把本测试二进制当作「写入子进程」再次拉起（--exact + --ignored），
// 让其持续原子写入，父进程在随机时刻**强杀**它（unix: SIGKILL / Windows: TerminateProcess），
// 然后按 AC-REL-01 逐项校验不变量：
//   ① 目标文件必须是「完整旧内容」或「完整新内容」；
//   ② 不得出现零字节文件；
//   ③ 模拟重启时的清理后，用户目录不得残留 .kp-tmp-*。
//
// 默认轮数 24（CI 友好）；AC-REL-01 的全量 1000 次见下方 #[ignore] 用例：
//   cargo test -p kp-domain --test reliability -- --ignored ac_rel_01_full_scale
// ─────────────────────────────────────────────────────────────────────────────

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CHILD_ENV: &str = "KP_RELIABILITY_CHILD";
const PAYLOAD_LEN: usize = 64 * 1024;

fn payloads() -> (Vec<u8>, Vec<u8>) {
    (vec![b'A'; PAYLOAD_LEN], vec![b'B'; PAYLOAD_LEN])
}

/// 子进程模式：持续原子写入，直到被父进程强杀。
#[test]
#[ignore = "仅供崩溃测试通过 KP_RELIABILITY_CHILD 自举调用"]
fn crash_child_writer() {
    let Ok(dir) = std::env::var(CHILD_ENV) else {
        return; // 直接运行（无环境变量）时不做任何事
    };
    let dir = PathBuf::from(dir);
    let (a, b) = payloads();
    let mut pass = 0usize;
    loop {
        // 首轮即写「新内容」：否则子进程在首轮被强杀时可能只有旧内容，
        // 使 AC-REL-01 的「旧或新」断言失去区分度
        let data = if pass.is_multiple_of(2) { &b } else { &a };
        // 每轮把 100 个文件全部重写一遍（AC-REL-01：对 100 篇笔记各自执行写入）
        for index in 0..NOTE_COUNT {
            if atomic_write(&dir.join(note_name(index)), data).is_err() {
                // 极端情况下（例如被占用）子进程退出即可，父进程仍会校验不变量
                return;
            }
        }
        pass += 1;
    }
}

/// AC-REL-01 的笔记规模：100 篇。
const NOTE_COUNT: usize = 100;

fn note_name(index: usize) -> String {
    format!("note-{index:03}.md")
}

/// 简易 LCG：避免为随机等待引入新依赖。
fn next_rand(state: &mut u64) -> u64 {
    *state = state
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
    *state >> 33
}

fn seed() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u64;
    nanos | 1
}

fn count_temp_files(dir: &std::path::Path) -> usize {
    fs::read_dir(dir)
        .expect("目录应可读")
        .filter(|entry| {
            entry
                .as_ref()
                .map(|e| e.file_name().to_string_lossy().starts_with(TEMP_PREFIX))
                .unwrap_or(false)
        })
        .count()
}

/// 强杀写入进程 N 轮，每轮都校验 AC-REL-01 的三条不变量。
fn run_kill_rounds(iterations: usize) {
    let dir = tempfile::tempdir().expect("临时目录应可创建");
    let (a, b) = payloads();
    // 准备 100 篇笔记，均为「完整旧内容」
    for index in 0..NOTE_COUNT {
        atomic_write(&dir.path().join(note_name(index)), &a).expect("初始写入应成功");
    }

    let exe = std::env::current_exe().expect("应可定位测试二进制");
    let mut state = seed();
    // 防「空转」：必须观察到子进程确实写入过新内容，否则本测试没有证明力
    let mut saw_new_content = 0usize;

    for round in 0..iterations {
        let mut child = Command::new(&exe)
            .args(["--exact", "crash_child_writer", "--ignored", "--nocapture"])
            .env(CHILD_ENV, dir.path().to_string_lossy().to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("应可启动写入子进程");

        // 随机等待 5..80ms：覆盖「写临时文件」「fsync」「rename」各个阶段
        let wait_ms = 5 + next_rand(&mut state) % 76;
        std::thread::sleep(Duration::from_millis(wait_ms));
        let _ = child.kill(); // unix: SIGKILL；Windows: TerminateProcess
        let _ = child.wait();

        // ① 100 个文件必须各自为「完整旧内容」或「完整新内容」（绝无半截）
        // ② 不得出现零字节文件
        for index in 0..NOTE_COUNT {
            let path = dir.path().join(note_name(index));
            let data = fs::read(&path).unwrap_or_else(|err| {
                panic!(
                    "第 {round} 轮（等待 {wait_ms}ms）{} 不可读：{err}",
                    note_name(index)
                )
            });
            assert!(
                data == a || data == b,
                "第 {round} 轮 {} 为半截内容：{} 字节",
                note_name(index),
                data.len()
            );
            assert!(
                !data.is_empty(),
                "第 {round} 轮 {} 为零字节",
                note_name(index)
            );
            if data == b {
                saw_new_content += 1;
            }
        }

        // ③ 模拟重启清理：清理后用户目录不得残留临时文件
        cleanup_temp_files(dir.path()).expect("清理应成功");
        assert_eq!(
            count_temp_files(dir.path()),
            0,
            "第 {round} 轮清理后仍有 .kp-tmp-* 残留"
        );
    }

    assert!(
        saw_new_content > 0,
        "整个测试期间从未观察到新内容——子进程可能没有真正写入，测试无证明力"
    );
}

#[test]
fn ac_rel_01_kill_during_write_never_corrupts() {
    let iterations = std::env::var("KP_CRASH_ITER")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(24);
    run_kill_rounds(iterations);
}

#[test]
#[ignore = "AC-REL-01 全量 1000 次强杀（耗时数分钟，按需手动运行）"]
fn ac_rel_01_full_scale() {
    run_kill_rounds(1000);
}
/// DEBT-33 / AC-REL-04：确定性注入 write/fsync/rename 的 ENOSPC(=E_IO_FAILURE)。
/// 每个阶段都必须：错误码/文案正确、旧文件完整、临时文件清光；注入已被消费后重试成功。
#[cfg(debug_assertions)]
#[test]
fn ac_rel_04_enospc_keeps_old_file_and_cleans_temp() {
    use kp_domain::note_io::fault::{arm_next, clear, IoFaultPhase};
    use kp_domain::note_io::{mtime_ms, write_note};
    let old = vec![b'O'; 4096];
    let new = vec![b'N'; 32 * 1024];
    for phase in [
        IoFaultPhase::Write,
        IoFaultPhase::Sync,
        IoFaultPhase::Rename,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.md");
        atomic_write(&target, &old).unwrap();
        let before = mtime_ms(&target).unwrap();
        arm_next(phase);
        let err = write_note(&target, &new, Some(before)).expect_err("注入阶段必须失败");
        assert_eq!(err.code(), "E_IO_FAILURE", "{phase:?} 错误码：{err:?}");
        assert!(
            err.to_string().contains("磁盘空间"),
            "{phase:?} 提示应让用户检查磁盘空间：{err}"
        );
        assert_eq!(
            fs::read(&target).unwrap(),
            old,
            "{phase:?} 旧内容必须完整保留"
        );
        assert_eq!(
            count_temp_files(dir.path()),
            0,
            "{phase:?} 必须清理临时文件"
        );
        let after = write_note(&target, &new, Some(before)).expect("一次注入后重试应成功");
        assert_eq!(
            fs::read(&target).unwrap(),
            new,
            "{phase:?} 重试应写入完整新内容"
        );
        assert_ne!(after, before);
        clear();
    }
}
