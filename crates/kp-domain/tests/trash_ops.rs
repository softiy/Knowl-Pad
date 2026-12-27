//! M7 领域层回收站清单/恢复/彻底删除判据（D-68 §5.3.8.1）。
use kp_domain::file_trash::move_to_trash;
use kp_domain::trash_list::list_trash;
use kp_domain::trash_manifest::{
    append_commit, append_intent, manifest_path, read_manifest, TrashRecord,
};
use kp_domain::trash_remove::{cleanup_expired, delete_permanently, empty_trash};
use kp_domain::trash_restore::{restore_trash, RestorePolicy};
use std::fs;
use std::path::Path;

fn seed(
    root: &Path,
    id: &str,
    original: &str,
    is_dir: bool,
    deleted_at: i64,
    trash_rel: &str,
    body: &str,
) {
    let path = root.join(trash_rel);
    if is_dir {
        fs::create_dir_all(path.join("sub")).unwrap();
        fs::write(path.join("x.txt"), body).unwrap();
        fs::write(path.join("sub/y.txt"), "123456").unwrap();
    } else {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }
    let rec = TrashRecord {
        id: id.to_string(),
        original_rel_path: original.to_string(),
        is_dir,
        deleted_at_ms: deleted_at,
        trash_rel_path: trash_rel.to_string(),
        batch: false,
    };
    append_intent(root, &rec).unwrap();
    append_commit(root, id).unwrap();
}

#[test]
fn list_sorts_newest_first_and_counts_directory_size_and_children() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "f1",
        "a.md",
        false,
        100,
        ".knowlpad/trash/2024-01/f1-a.md",
        "abc",
    );
    seed(
        root,
        "d2",
        "folder",
        true,
        200,
        ".knowlpad/trash/2024-01/d2-folder",
        "1234",
    );
    seed(
        root,
        "f3",
        "b.md",
        false,
        300,
        ".knowlpad/trash/2024-01/f3-b.md",
        "z",
    );
    let page = list_trash(root, Some(1)).unwrap();
    assert_eq!(page.total, 3);
    assert_eq!(page.page, 1);
    assert_eq!(page.page_size, 50);
    assert_eq!(
        page.items
            .iter()
            .map(|i| i.trash_id.as_str())
            .collect::<Vec<_>>(),
        vec!["f3", "d2", "f1"]
    );
    assert_eq!(page.items[2].size_bytes, 3);
    let folder = &page.items[1];
    assert!(folder.is_dir);
    assert_eq!(folder.child_count, 3, "x.txt + sub + sub/y.txt");
    assert_eq!(folder.size_bytes, 10, "4 + 6");
    assert!(list_trash(root, Some(2)).unwrap().items.is_empty());
    assert_eq!(list_trash(root, Some(0)).unwrap().page, 1);
}

#[test]
fn default_restore_round_trips_and_removes_the_manifest_item() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("A.md"), "旧内容").unwrap();
    move_to_trash(root, &root.join("A.md"), "A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    let result = restore_trash(root, &id, &RestorePolicy::Fail).unwrap();
    assert_eq!(result.rel_path, "A.md");
    assert!(!result.renamed);
    assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "旧内容");
    assert!(read_manifest(root).unwrap().items.is_empty());
}

#[test]
fn restore_never_overwrites_and_rename_new_keeps_both() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("A.md"), "A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    fs::write(root.join("A.md"), "新").unwrap();
    let err = restore_trash(root, &id, &RestorePolicy::Fail).unwrap_err();
    assert_eq!(err.code(), "E_TRASH_RESTORE_CONFLICT");
    assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "新");
    let result = restore_trash(root, &id, &RestorePolicy::RenameNew).unwrap();
    assert_eq!(result.rel_path, "A 1.md");
    assert!(result.renamed);
    assert_eq!(fs::read_to_string(root.join("A 1.md")).unwrap(), "旧");
    assert_eq!(fs::read_to_string(root.join("A.md")).unwrap(), "新");
}

#[test]
fn restore_to_target_dir_uses_original_name_and_refuses_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("notes")).unwrap();
    fs::create_dir_all(root.join("archive")).unwrap();
    fs::write(root.join("notes/A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("notes/A.md"), "notes/A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    let result = restore_trash(root, &id, &RestorePolicy::TargetDir("archive".into())).unwrap();
    assert_eq!(result.rel_path, "archive/A.md");
    assert!(!result.renamed);
    assert_eq!(fs::read_to_string(root.join("archive/A.md")).unwrap(), "旧");
}

#[test]
fn permanent_delete_only_removes_selected_entity_and_is_idempotent_error_afterwards() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "a",
        "a.md",
        false,
        1,
        ".knowlpad/trash/2024-01/a-a.md",
        "A",
    );
    seed(
        root,
        "b",
        "b.md",
        false,
        2,
        ".knowlpad/trash/2024-01/b-b.md",
        "B",
    );
    delete_permanently(root, "a").unwrap();
    assert!(!root.join(".knowlpad/trash/2024-01/a-a.md").exists());
    assert!(root.join(".knowlpad/trash/2024-01/b-b.md").exists());
    assert!(!read_manifest(root).unwrap().items.contains_key("a"));
    assert_eq!(
        delete_permanently(root, "a").unwrap_err().code(),
        "E_FILE_NOT_FOUND"
    );
}

#[test]
fn empty_removes_everything_and_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "a",
        "a.md",
        false,
        1,
        ".knowlpad/trash/2024-01/a-a.md",
        "A",
    );
    seed(
        root,
        "b",
        "b.md",
        false,
        2,
        ".knowlpad/trash/2024-01/b-b.md",
        "B",
    );
    let first = empty_trash(root).unwrap();
    assert_eq!(first.deleted_count, 2);
    assert_eq!(list_trash(root, None).unwrap().total, 0);
    assert_eq!(empty_trash(root).unwrap().deleted_count, 0);
}

#[test]
fn cleanup_expired_keeps_thirty_day_boundary_and_younger_items() {
    let day = 86_400_000i64;
    let now = 1_800_000_000_000i64;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "old",
        "old.md",
        false,
        now - 31 * day,
        ".knowlpad/trash/2024-01/old-old.md",
        "O",
    );
    seed(
        root,
        "new",
        "new.md",
        false,
        now - 29 * day,
        ".knowlpad/trash/2024-01/new-new.md",
        "N",
    );
    let out = cleanup_expired(root, now, 30).unwrap();
    assert_eq!((out.deleted_count, out.kept_count), (1, 1));
    assert!(!root.join(".knowlpad/trash/2024-01/old-old.md").exists());
    assert!(root.join(".knowlpad/trash/2024-01/new-new.md").exists());
    assert_eq!(list_trash(root, None).unwrap().total, 1);
}

#[test]
fn restore_target_dir_rejects_escape_and_missing_dir_without_moving_entity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("notes")).unwrap();
    fs::write(root.join("notes/A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("notes/A.md"), "notes/A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    for bad in ["../evil", "notes/../../evil", "missing-dir"] {
        let result = restore_trash(root, &id, &RestorePolicy::TargetDir(bad.to_string()));
        assert!(result.is_err(), "targetDir={bad} 必须被拒：{result:?}");
        assert!(
            read_manifest(root).unwrap().items.contains_key(&id),
            "失败不得移出清单"
        );
        assert!(!root.join("notes/A.md").exists(), "失败不得留下半恢复");
    }
}

#[test]
fn rename_new_uses_next_free_suffix_for_unicode_and_directory_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("notes")).unwrap();
    fs::write(root.join("notes/笔记.md"), "旧 Unicode 正文").unwrap();
    move_to_trash(root, &root.join("notes/笔记.md"), "notes/笔记.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    fs::write(root.join("notes/笔记.md"), "新 Unicode 正文").unwrap();
    fs::write(root.join("notes/笔记 1.md"), "占位").unwrap();
    let restored = restore_trash(root, &id, &RestorePolicy::RenameNew).unwrap();
    assert_eq!(restored.rel_path, "notes/笔记 2.md");
    assert!(restored.renamed);
    assert_eq!(
        fs::read_to_string(root.join("notes/笔记 2.md")).unwrap(),
        "旧 Unicode 正文"
    );
    assert_eq!(
        fs::read_to_string(root.join("notes/笔记.md")).unwrap(),
        "新 Unicode 正文"
    );

    fs::create_dir_all(root.join("目录/sub")).unwrap();
    fs::write(root.join("目录/meta.txt"), "旧目录内容").unwrap();
    move_to_trash(root, &root.join("目录"), "目录", true).unwrap();
    let dir_id = read_manifest(root)
        .unwrap()
        .items
        .values()
        .find(|r| r.is_dir)
        .unwrap()
        .id
        .clone();
    fs::create_dir_all(root.join("目录")).unwrap();
    fs::write(root.join("目录/new.txt"), "新目录占位").unwrap();
    let restored = restore_trash(root, &dir_id, &RestorePolicy::RenameNew).unwrap();
    assert_eq!(restored.rel_path, "目录 1");
    assert!(restored.renamed);
    assert_eq!(
        fs::read_to_string(root.join("目录 1/meta.txt")).unwrap(),
        "旧目录内容"
    );
    assert!(root.join("目录/new.txt").exists());
}

#[cfg(windows)]
#[test]
fn rename_new_and_fail_treat_case_variants_as_occupied_on_windows() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("A.md"), "A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    fs::write(root.join("a.md"), "新").unwrap();
    assert_eq!(
        restore_trash(root, &id, &RestorePolicy::Fail)
            .unwrap_err()
            .code(),
        "E_TRASH_RESTORE_CONFLICT"
    );
    fs::write(root.join("a 1.md"), "占位").unwrap();
    let restored = restore_trash(root, &id, &RestorePolicy::RenameNew).unwrap();
    assert_eq!(restored.rel_path, "A 2.md");
    assert_eq!(fs::read_to_string(root.join("A 2.md")).unwrap(), "旧");
    assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "新");
}

#[test]
fn target_dir_conflict_refuses_without_overwriting_or_consuming_item() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("archive")).unwrap();
    fs::write(root.join("A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("A.md"), "A.md", false).unwrap();
    let id = read_manifest(root)
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    fs::write(root.join("archive/A.md"), "新占位").unwrap();
    let err = restore_trash(root, &id, &RestorePolicy::TargetDir("archive".into())).unwrap_err();
    assert_eq!(err.code(), "E_TRASH_RESTORE_CONFLICT");
    assert_eq!(
        fs::read_to_string(root.join("archive/A.md")).unwrap(),
        "新占位"
    );
    assert!(read_manifest(root).unwrap().items.contains_key(&id));
    assert!(!root.join("A.md").exists());
}

#[test]
fn append_restore_failure_rolls_back_the_renamed_file_to_trash() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("A.md"), "旧").unwrap();
    move_to_trash(root, &root.join("A.md"), "A.md", false).unwrap();
    let rec = read_manifest(root)
        .unwrap()
        .items
        .values()
        .next()
        .unwrap()
        .clone();
    let lock = manifest_path(root).with_extension("lock");
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    assert!(restore_trash(root, &rec.id, &RestorePolicy::Fail).is_err());
    assert!(!root.join("A.md").exists());
    assert!(root.join(&rec.trash_rel_path).exists());
    assert!(read_manifest(root).unwrap().items.contains_key(&rec.id));
}

#[test]
fn permanent_delete_works_for_directory_and_attachment_entities() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "d",
        "folder",
        true,
        1,
        ".knowlpad/trash/2024-01/d-folder",
        "D",
    );
    seed(
        root,
        "pic",
        "assets/pic.png",
        false,
        2,
        ".knowlpad/trash/2024-01/pic-pic.png",
        "PNG",
    );
    assert!(root
        .join(".knowlpad/trash/2024-01/d-folder/sub/y.txt")
        .exists());
    delete_permanently(root, "d").unwrap();
    assert!(!root.join(".knowlpad/trash/2024-01/d-folder").exists());
    assert!(root.join(".knowlpad/trash/2024-01/pic-pic.png").exists());
    delete_permanently(root, "pic").unwrap();
    assert!(!root.join(".knowlpad/trash/2024-01/pic-pic.png").exists());
    assert_eq!(list_trash(root, None).unwrap().total, 0);
}

#[test]
fn empty_trash_removes_parseable_items_but_keeps_corrupt_manifest_evidence() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(
        root,
        "good",
        "good.md",
        false,
        1,
        ".knowlpad/trash/2024-01/good-good.md",
        "G",
    );
    let mf = manifest_path(root);
    let mut f = fs::OpenOptions::new().append(true).open(&mf).unwrap();
    f.write_all(b"{broken json line\n").unwrap();
    drop(f);
    assert!(read_manifest(root)
        .unwrap()
        .warnings
        .iter()
        .any(|w| w.contains("损坏")));
    assert_eq!(empty_trash(root).unwrap().deleted_count, 1);
    assert!(!root.join(".knowlpad/trash/2024-01/good-good.md").exists());
    let after = read_manifest(root).unwrap();
    assert!(after.items.is_empty());
    assert!(
        after.warnings.iter().any(|w| w.contains("损坏")),
        "坏行证据不得被清空操作静默丢掉"
    );
    assert!(fs::read_to_string(&mf)
        .unwrap()
        .contains("{broken json line"));
    assert_eq!(empty_trash(root).unwrap().deleted_count, 0);
}
