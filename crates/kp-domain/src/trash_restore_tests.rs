//! trash_restore 的单元测试（P1-06：targetDir 不得恢复到受保护目录；合法目录仍可恢复）。
use super::*;
use crate::file_trash::move_to_trash;
use crate::trash_manifest::read_manifest;

fn seeded_root() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("notes")).unwrap();
    fs::write(dir.path().join("notes/A.md"), "旧").unwrap();
    move_to_trash(
        dir.path(),
        &dir.path().join("notes/A.md"),
        "notes/A.md",
        false,
    )
    .unwrap();
    let id = read_manifest(dir.path())
        .unwrap()
        .items
        .keys()
        .next()
        .unwrap()
        .clone();
    (dir, id)
}

#[test]
fn target_dir_rejects_protected_dirs_without_moving_the_entity() {
    let (dir, id) = seeded_root();
    let root = dir.path();
    for protected in [".knowlpad", ".KNOWLPAD", ".obsidian", ".git"] {
        if protected.eq_ignore_ascii_case(".obsidian") || protected.eq_ignore_ascii_case(".git") {
            fs::create_dir_all(root.join(protected)).unwrap();
        }
        let err = restore_trash(root, &id, &RestorePolicy::TargetDir(protected.into()))
            .expect_err("受保护目录必须拒绝");
        assert_eq!(err.code(), "E_PATH_ESCAPE_DENY", "{protected}: {err}");
        assert!(
            !root.join(protected).join("A.md").exists(),
            "{protected} 不得被写入"
        );
        assert!(!root.join("notes/A.md").exists(), "失败不得留下半恢复");
        assert!(
            read_manifest(root).unwrap().items.contains_key(&id),
            "失败不得移出清单"
        );
    }
    for escape in ["notes/../.knowlpad", "../.knowlpad"] {
        let err = restore_trash(root, &id, &RestorePolicy::TargetDir(escape.into()))
            .expect_err("借 .. 进入受保护目录/越界同样必须拒绝");
        assert!(
            ["E_PATH_ESCAPE_DENY", "E_PATH_OUTSIDE_VAULT"].contains(&err.code()),
            "{escape}: {}",
            err.code()
        );
        assert!(!root.join("notes/A.md").exists());
        assert!(read_manifest(root).unwrap().items.contains_key(&id));
    }
}

#[test]
fn legal_target_dir_still_restores_after_protected_dir_is_rejected() {
    let (dir, id) = seeded_root();
    let root = dir.path();
    fs::create_dir_all(root.join("archive")).unwrap();
    assert!(restore_trash(root, &id, &RestorePolicy::TargetDir(".knowlpad".into())).is_err());
    let result = restore_trash(root, &id, &RestorePolicy::TargetDir("archive".into())).unwrap();
    assert_eq!(result.rel_path, "archive/A.md");
    assert_eq!(fs::read_to_string(root.join("archive/A.md")).unwrap(), "旧");
    assert!(!read_manifest(root).unwrap().items.contains_key(&id));
}
