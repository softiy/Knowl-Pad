//! M7 回收站命令层的形状、启动清理与冲突策略反序列化判据。
use super::*;
use kp_domain::trash_manifest::{append_commit, append_intent, TrashRecord};
use kp_domain::trash_restore::RestorePolicy;
use serde_json::json;

fn seed(root: &std::path::Path, id: &str, name: &str, deleted_at: i64) {
    let rel = format!(".knowlpad/trash/2024-01/{id}-{name}");
    let path = root.join(&rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, name).unwrap();
    let rec = TrashRecord {
        id: id.to_string(),
        original_rel_path: name.to_string(),
        is_dir: false,
        deleted_at_ms: deleted_at,
        trash_rel_path: rel,
    };
    append_intent(root, &rec).unwrap();
    append_commit(root, id).unwrap();
}

#[test]
fn cleanup_on_open_uses_default_30_days_without_global_db() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let day = 86_400_000i64;
    let now = now_ms();
    seed(&root, "old", "old.md", now - 31 * day);
    seed(&root, "new", "new.md", now - 29 * day);
    let state = AppState::new();
    state.set_root(Some(root.clone()));
    cleanup_on_open(&state);
    let page = trash_list::list_trash(&root, None).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].trash_id, "new");
}

#[test]
fn restore_conflict_arg_accepts_three_shapes_and_unknown_is_error() {
    let fail: crate::commands::trash_view::RestoreConflictArg =
        serde_json::from_value(json!("fail")).unwrap();
    assert_eq!(fail.into_policy().unwrap(), RestorePolicy::Fail);
    let rename: crate::commands::trash_view::RestoreConflictArg =
        serde_json::from_value(json!("renameNew")).unwrap();
    assert_eq!(rename.into_policy().unwrap(), RestorePolicy::RenameNew);
    let target: crate::commands::trash_view::RestoreConflictArg =
        serde_json::from_value(json!({ "targetDir": "archive" })).unwrap();
    assert_eq!(
        target.into_policy().unwrap(),
        RestorePolicy::TargetDir("archive".into())
    );
    let bad: crate::commands::trash_view::RestoreConflictArg =
        serde_json::from_value(json!("overwrite")).unwrap();
    assert!(bad.into_policy().is_err());
}

#[test]
fn trash_page_serializes_ipc_camel_case_fields() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    seed(root, "a", "a.md", 1);
    let value = serde_json::to_value(trash_list::list_trash(root, None).unwrap()).unwrap();
    assert_eq!(value["pageSize"], json!(50));
    assert_eq!(value["items"][0]["trashId"], json!("a"));
    assert!(value["items"][0].get("sizeBytes").is_some());
    assert!(value["warnings"].is_array());
}
