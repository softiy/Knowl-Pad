//! FR-TRASH-10 可取消批删除：1000 文件进度、取消回滚、半批崩溃恢复。
use kp_domain::trash_batch::{delete_batch, BatchPhase};
use kp_domain::trash_list::list_trash;
use kp_domain::trash_manifest::{
    append_intent, manifest_path, read_manifest, recover_manifest, TrashRecord,
};
use std::cell::Cell;
use std::fs;

fn make_bulk(root: &std::path::Path, dirs: usize, files_per_dir: usize) -> usize {
    let bulk = root.join("bulk");
    for d in 0..dirs {
        let dir = bulk.join(format!("d{d}"));
        fs::create_dir_all(&dir).unwrap();
        for f in 0..files_per_dir {
            fs::write(dir.join(format!("f{f}.md")), format!("x{d}-{f}")).unwrap();
        }
    }
    dirs + dirs * files_per_dir
}

#[test]
fn batch_delete_1000_files_reports_progress_and_leaves_one_trash_item() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let expected = make_bulk(root, 10, 100);
    let mut progress = Vec::new();
    let outcome = delete_batch(
        root,
        "bulk",
        true,
        &mut |phase, done, total| {
            progress.push((phase, done, total));
        },
        &|| false,
        &|| true,
    )
    .unwrap();
    assert_eq!(outcome.trashed_count, expected as u64);
    assert_eq!(
        progress.first(),
        Some(&(BatchPhase::Moving, 0, expected as u64))
    );
    assert_eq!(
        progress.last(),
        Some(&(BatchPhase::Moving, expected as u64, expected as u64))
    );
    assert!(
        progress.windows(2).all(|w| w[1].1 == w[0].1 + 1),
        "逐项进度连续"
    );
    assert!(!root.join("bulk").exists(), "原目录应消失");
    let state = read_manifest(root).unwrap();
    assert!(
        state.warnings.is_empty(),
        "正常批删除不应有损坏行：{:?}",
        state.warnings
    );
    assert_eq!(state.items.len(), 1, "顶层只应留下一条 TrashItem");
    let rec = state.items.values().next().unwrap();
    assert!(rec.is_dir && rec.original_rel_path == "bulk");
    let page = list_trash(root, None).unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].child_count, expected as u64);
    assert!(page.items[0].size_bytes > 0);
}

#[test]
fn batch_cancel_stops_at_progress_and_rolls_back_moved_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let bulk = root.join("bulk");
    fs::create_dir_all(&bulk).unwrap();
    for i in 0..30 {
        fs::write(bulk.join(format!("f{i}.md")), format!("body-{i}")).unwrap();
    }
    let completed = Cell::new(0u64);
    let mut progress = Vec::new();
    let err = delete_batch(
        root,
        "bulk",
        true,
        &mut |phase, done, total| {
            progress.push((phase, done, total));
            if phase == BatchPhase::Moving {
                completed.set(done);
            }
        },
        &|| completed.get() >= 7,
        &|| true,
    )
    .unwrap_err();
    assert_eq!(err.code(), "E_CANCELLED");
    assert_eq!(
        fs::read_dir(&bulk).unwrap().count(),
        30,
        "所有 30 个文件都必须回原处"
    );
    for i in 0..30 {
        assert_eq!(
            fs::read_to_string(bulk.join(format!("f{i}.md"))).unwrap(),
            format!("body-{i}")
        );
    }
    let state = read_manifest(root).unwrap();
    assert!(
        state.items.is_empty() && state.pending.is_empty(),
        "取消后不应留在清单"
    );
    assert_eq!(list_trash(root, None).unwrap().total, 0);
    assert!(
        progress.iter().any(|p| p.0 == BatchPhase::RollingBack),
        "取消必须报告回滚进度"
    );
}

#[test]
fn startup_recovery_rolls_back_an_interrupted_batch_without_data_loss() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let bulk = root.join("bulk");
    fs::create_dir_all(&bulk).unwrap();
    fs::create_dir_all(bulk.join("empty_nested/deep")).unwrap();
    for i in 0..3 {
        fs::write(bulk.join(format!("f{i}.md")), format!("body-{i}")).unwrap();
    }
    let rec = TrashRecord {
        id: "batch-1".to_string(),
        original_rel_path: "bulk".to_string(),
        is_dir: true,
        deleted_at_ms: 1,
        trash_rel_path: ".knowlpad/trash/2024-01/batch-1-bulk".to_string(),
        batch: true,
    };
    append_intent(root, &rec).unwrap();
    let trash = root.join(&rec.trash_rel_path);
    fs::create_dir_all(&trash).unwrap();
    for i in 0..2 {
        fs::rename(
            bulk.join(format!("f{i}.md")),
            trash.join(format!("f{i}.md")),
        )
        .unwrap();
    }
    fs::rename(bulk.join("empty_nested"), trash.join("empty_nested")).unwrap();
    let report = recover_manifest(root).unwrap();
    assert_eq!(report.aborted, vec!["batch-1".to_string()]);
    assert!(root.join("bulk").is_dir());
    assert!(
        root.join("bulk/empty_nested/deep").is_dir(),
        "半批恢复必须把已移走的空目录也重建"
    );
    for i in 0..3 {
        assert_eq!(
            fs::read_to_string(root.join(format!("bulk/f{i}.md"))).unwrap(),
            format!("body-{i}")
        );
    }
    assert!(read_manifest(root).unwrap().pending.is_empty());
}

#[test]
fn commit_append_failure_rolls_back_entries_including_empty_dirs() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let bulk = root.join("bulk");
    fs::create_dir_all(bulk.join("empty_nested/deep")).unwrap();
    fs::write(bulk.join("keep.md"), "keep").unwrap();
    let mp = manifest_path(root);
    let mut sabotaged = false;
    let err = delete_batch(
        root,
        "bulk",
        true,
        &mut |phase, done, total| {
            if phase == BatchPhase::Moving && done == total && !sabotaged {
                sabotaged = true;
                fs::remove_file(&mp).unwrap();
                fs::create_dir(&mp).unwrap();
            }
        },
        &|| false,
        &|| true,
    )
    .unwrap_err();
    assert!(!err.code().is_empty());
    assert!(bulk.join("keep.md").is_file(), "提交失败必须恢复文件");
    assert!(
        bulk.join("empty_nested/deep").is_dir(),
        "提交失败回滚也必须保留空目录"
    );
}

#[test]
fn normal_pending_directory_is_not_misclassified_as_a_batch() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::create_dir_all(root.join("bulk")).unwrap();
    fs::write(root.join("bulk/keep.md"), "keep").unwrap();
    let rec = TrashRecord {
        id: "normal-1".to_string(),
        original_rel_path: "bulk".to_string(),
        is_dir: true,
        deleted_at_ms: 1,
        trash_rel_path: ".knowlpad/trash/2024-01/normal-1-bulk".to_string(),
        batch: false,
    };
    append_intent(root, &rec).unwrap();
    fs::create_dir_all(root.join(&rec.trash_rel_path)).unwrap();
    fs::write(root.join(&rec.trash_rel_path).join("keep.md"), "old").unwrap();
    let report = recover_manifest(root).unwrap();
    assert!(report.aborted.is_empty(), "普通 pending 不得被当半批回滚");
    assert!(!report.warnings.is_empty(), "两边都在必须告警并保留");
    assert_eq!(
        fs::read_to_string(root.join("bulk/keep.md")).unwrap(),
        "keep"
    );
    assert!(
        root.join(&rec.trash_rel_path).is_dir(),
        "回收站实体不得被擅动"
    );
}

#[test]
fn commit_failure_on_top_level_empty_directory_restores_the_root() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let bulk = root.join("bulk");
    fs::create_dir_all(&bulk).unwrap();
    let mp = manifest_path(root);
    let mut sabotaged = false;
    let err = delete_batch(
        root,
        "bulk",
        true,
        &mut |phase, done, total| {
            if phase == BatchPhase::Moving && done == total && !sabotaged {
                sabotaged = true;
                fs::remove_file(&mp).unwrap();
                fs::create_dir(&mp).unwrap();
            }
        },
        &|| false,
        &|| true,
    )
    .unwrap_err();
    assert!(!err.code().is_empty());
    assert!(bulk.is_dir(), "空的顶层目录在回滚后必须重新存在");
    assert_eq!(fs::read_dir(&bulk).unwrap().count(), 0);
}
