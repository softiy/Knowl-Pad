//! 回收站清单判据（FR-TRASH-02/12、D-68）：intent→移动→commit、逐行降级、启动恢复。
use kp_domain::file_trash::move_to_trash;
use kp_domain::trash_manifest::{
    append_intent, manifest_path, read_manifest, recover_manifest, TrashRecord,
};
use std::fs;
use std::io::Write;
use std::sync::{Arc, Barrier};
use std::thread;

fn record(id: &str, original: &str) -> TrashRecord {
    TrashRecord {
        id: id.to_string(),
        original_rel_path: original.to_string(),
        is_dir: false,
        deleted_at_ms: 1_700_000_000_000,
        trash_rel_path: format!(".knowlpad/trash/2023-11/{id}-a.md"),
        batch: false,
    }
}

/// 清单写不进去时必须在移动前中止：intent 落盘失败就不得动实体。
#[test]
fn manifest_write_failure_aborts_before_move() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    fs::write(root.join("a.md"), "# 甲\n").expect("写笔记");
    let trash_dir = root.join(".knowlpad/trash");
    fs::create_dir_all(&trash_dir).expect("建回收站目录");
    fs::create_dir_all(trash_dir.join("manifest.json")).expect("把清单路径占成目录");

    let err =
        move_to_trash(root, &root.join("a.md"), "a.md", false).expect_err("清单写不进去时必须报错");
    let msg = format!("{err:?}");
    assert!(msg.contains("回收站清单写入失败"), "要说明清单失败：{msg}");
    assert!(msg.contains("未移动任何文件"), "必须说明未移动：{msg}");
    assert!(root.join("a.md").exists(), "文件必须仍在原位置");
    assert_eq!(
        fs::read_to_string(root.join("a.md")).expect("读回"),
        "# 甲\n"
    );
}

#[test]
fn move_commits_manifest_and_reads_it_back() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    fs::write(root.join("a.md"), "甲").expect("写文件");
    let trash_rel = move_to_trash(root, &root.join("a.md"), "a.md", false).expect("移动成功");
    let state = read_manifest(root).expect("读清单");
    assert!(
        state.warnings.is_empty(),
        "正常清单不应有告警：{:?}",
        state.warnings
    );
    assert_eq!(state.items.len(), 1);
    let rec = state.items.values().next().expect("一项");
    assert_eq!(rec.original_rel_path, "a.md");
    assert_eq!(rec.trash_rel_path, trash_rel);
    assert!(root.join(&trash_rel).is_file(), "实体必须在回收站");
    assert!(state.pending.is_empty(), "成功项不得仍 pending");
}

#[test]
fn recovery_commits_an_intent_after_the_entity_was_moved() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    fs::write(root.join("a.md"), "甲").expect("写文件");
    let rec = record("id-1", "a.md");
    append_intent(root, &rec).expect("写 intent");
    fs::create_dir_all(root.join(&rec.trash_rel_path).parent().unwrap()).unwrap();
    fs::rename(root.join("a.md"), root.join(&rec.trash_rel_path)).unwrap();

    let report = recover_manifest(root).expect("恢复");
    assert_eq!(report.committed, vec!["id-1".to_string()]);
    let state = read_manifest(root).expect("再读");
    assert!(state.items.contains_key("id-1"), "补 commit 后应成为正式项");
    assert!(state.pending.is_empty());
}

#[test]
fn recovery_aborts_an_intent_when_nothing_moved() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    fs::write(root.join("a.md"), "甲").expect("写文件");
    append_intent(root, &record("id-2", "a.md")).expect("写 intent");
    let report = recover_manifest(root).expect("恢复");
    assert_eq!(report.aborted, vec!["id-2".to_string()]);
    let state = read_manifest(root).expect("再读");
    assert!(state.items.is_empty() && state.pending.is_empty());
    assert!(root.join("a.md").exists(), "未移动的文件不得消失");
}

#[test]
fn bad_and_truncated_lines_do_not_block_later_records() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    fs::write(root.join("a.md"), "甲").expect("写 a");
    move_to_trash(root, &root.join("a.md"), "a.md", false).unwrap();
    let mut f = fs::OpenOptions::new()
        .append(true)
        .open(manifest_path(root))
        .unwrap();
    f.write_all(b"not-json\n{\"kind\":\"intent\",\"id\":\"half\"")
        .unwrap();
    drop(f);
    fs::write(root.join("b.md"), "乙").expect("写 b");
    move_to_trash(root, &root.join("b.md"), "b.md", false).expect("坏行后仍应可写");

    let state = read_manifest(root).expect("读清单");
    assert_eq!(state.items.len(), 2, "两条合法提交都应可读");
    assert_eq!(
        state.warnings.len(),
        2,
        "坏行和截断行各一条告警：{:?}",
        state.warnings
    );
    assert!(state.pending.is_empty(), "不能把截断 intent 当有效项");
}

#[test]
fn legacy_array_is_still_readable_and_migrates_on_next_append() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let path = manifest_path(root);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let old = r#"[{"id":"old","originalRelPath":"old.md","isDir":false,"deletedAtMs":1,"trashRelPath":".knowlpad/trash/2024-01/old-old.md"}]"#;
    fs::write(&path, old).expect("写旧数组");
    let before = read_manifest(root).expect("旧数组可读");
    assert!(before.items.contains_key("old"));

    append_intent(root, &record("new", "new.md")).expect("追加时迁移");
    let raw = fs::read_to_string(&path).expect("读回");
    assert!(
        !raw.trim_start().starts_with('['),
        "迁移后应是 JSONL：{raw}"
    );
    let after = read_manifest(root).expect("迁移后可读");
    assert!(after.items.contains_key("old"), "旧条目不得丢");
    assert!(after.pending.contains_key("new"));
    assert!(
        after.warnings.is_empty(),
        "迁移不应产生坏行：{:?}",
        after.warnings
    );
}

#[test]
fn concurrent_intents_are_whole_lines() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = Arc::new(dir.path().to_path_buf());
    let barrier = Arc::new(Barrier::new(8));
    let mut handles = Vec::new();
    for i in 0..8 {
        let root = Arc::clone(&root);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let id = format!("id-{i}");
            barrier.wait();
            append_intent(&root, &record(&id, &format!("note-{i}.md"))).unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    let state = read_manifest(&root).expect("读清单");
    assert_eq!(state.pending.len(), 8);
    assert!(
        state.warnings.is_empty(),
        "并发追加不得切坏行：{:?}",
        state.warnings
    );
}

#[test]
fn manifest_append_blocks_when_another_handle_holds_os_file_lock() {
    use std::fs::OpenOptions;
    use std::time::Duration;
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path().to_path_buf();
    let lock_path = manifest_path(&root).with_extension("lock");
    std::fs::create_dir_all(lock_path.parent().unwrap()).unwrap();
    let held = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    held.lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let root2 = root.clone();
    std::thread::spawn(move || {
        let rec = record("blocked", "blocked.md");
        let result = append_intent(&root2, &rec);
        let _ = tx.send(result);
    });
    assert!(
        rx.recv_timeout(Duration::from_millis(300)).is_err(),
        "持锁期间另一个句柄的 append 必须阻塞"
    );
    drop(held);
    rx.recv_timeout(Duration::from_secs(5))
        .expect("释放 OS 锁后 append 必须继续")
        .expect("append should succeed after lock released");
}

#[test]
fn corrupted_legacy_array_fails_closed_without_modifying_manifest() {
    let dir = tempfile::tempdir().expect("临时目录");
    let root = dir.path();
    let path = manifest_path(root);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let old = br#"[{"id":"old","originalRelPath":"old.md","isDir":false,"deletedAtMs":1,"trashRelPath":".knowlpad/trash/2024-01/old-old.md"}, BROKEN]"#;
    fs::write(&path, old).expect("写损坏旧数组");
    let before = fs::read(&path).unwrap();
    let err = read_manifest(root).unwrap_err();
    assert_eq!(err.code(), "E_IO_FAILURE");
    assert!(err.to_string().contains("旧数组"));
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "读取失败不得修改原清单字节"
    );
    assert!(append_intent(root, &record("new", "new.md")).is_err());
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "无法迁移损坏旧数组时必须原样保留，不得覆盖"
    );
}
