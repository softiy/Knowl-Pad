//! P2-04 / DEBT-14 补齐的低成本命令层判据（真实命令函数或命令体 impl，不 mock）。
//! 只覆盖原先缺正向/错误一侧且无需 AppHandle/State 造假的命令；其余缺口在
//! perf/p2-04-command-matrix-2026-12-30.json 中如实登记。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::async_runtime::block_on;

use crate::commands::attach::attachment_search_by_name_impl;
use crate::commands::file::{file_validate_name, FileValidateNameArgs};
use crate::commands::search::{FindOptionsArg, InFileArgs, QuickOpenArgs};
use crate::commands::search_file::search_in_file_impl;
use crate::commands::search_index::search_quick_open_impl;
use crate::commands::tag::{tag_notes_impl, tag_tree_impl, TagNotesArgs};
use crate::commands::trash_batch::trash_delete_cancel;
use crate::commands::trash_batch_registry::{active, lock, BatchOp};
use crate::commands::trash_view::TrashCancelArgs;
use crate::state::AppState;

#[test]
fn ping_command_returns_pong() {
    assert_eq!(block_on(crate::commands::system::ping()), "pong");
}

#[test]
fn file_validate_name_command_maps_valid_and_invalid_payloads() {
    let ok = block_on(file_validate_name(FileValidateNameArgs {
        name: "ok.md".into(),
    }))
    .expect("合法文件名应返回 Ok");
    assert!(ok.valid, "ok.md 应合法");
    assert!(ok.reason.is_none(), "合法时不应给原因");
    for payload in ["CON", "a/b", "名称.", "na*me", "  空格开头"] {
        let r = block_on(file_validate_name(FileValidateNameArgs {
            name: payload.into(),
        }))
        .expect("非法名也是 Ok(valid=false)，不是命令错误");
        assert!(!r.valid, "{payload} 应判非法");
        assert!(r.reason.is_some(), "{payload} 应带可操作原因");
    }
}

#[test]
fn open_external_command_rejects_dangerous_url_before_opener() {
    for url in ["file:///C:/Windows/win.ini", "javascript:alert(1)", ""] {
        let err = block_on(crate::commands::system::open_external(url.into()))
            .expect_err("危险 scheme 必须在调用系统 opener 之前被拒绝");
        assert_eq!(err.0.code(), "E_PATH_ESCAPE_DENY", "{url:?}");
    }
}

#[test]
fn attachment_search_by_name_finds_attachments_and_requires_vault() {
    let dir = tempfile::tempdir().expect("临时 Vault");
    let root = dir.path().to_path_buf();
    std::fs::create_dir_all(root.join("assets")).expect("建目录");
    std::fs::write(root.join("assets/diagram.png"), b"png").expect("写附件");
    std::fs::write(root.join("note.md"), "![[assets/diagram.png]]\n").expect("写笔记");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    crate::index_engine::full_index(&pool, &root, |_, _| {}).expect("全量索引");
    let state = AppState::new();
    state.set_root(Some(root));
    state.set_index_db(Some(Arc::new(pool)));
    let hits = attachment_search_by_name_impl(&state, "diagram").expect("按名搜索");
    assert!(
        hits.iter().any(|h| h.rel_path == "assets/diagram.png"),
        "应按名字命中附件：{hits:?}"
    );
    assert!(
        attachment_search_by_name_impl(&state, "   ")
            .expect("空查询不该报错")
            .is_empty(),
        "空查询返回空列表"
    );
    let err = attachment_search_by_name_impl(&AppState::new(), "diagram")
        .expect_err("未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

#[test]
fn trash_delete_cancel_command_is_idempotent_and_reports_active_failure() {
    let unknown = block_on(trash_delete_cancel(TrashCancelArgs {
        operation_id: "quality-unknown-operation".into(),
    }));
    assert!(unknown.is_ok(), "未知/已结束作业应幂等成功");

    let key = "quality-active-failure".to_string();
    let op = Arc::new(BatchOp::default());
    op.finished.store(true, Ordering::Release);
    *lock(&op.failure) = Some("模拟回滚失败".to_string());
    {
        let mut map = lock(active());
        assert!(!map.contains_key(&key), "测试 key 不应已存在");
        map.insert(key.clone(), op);
    }
    let err = block_on(trash_delete_cancel(TrashCancelArgs {
        operation_id: key.clone(),
    }))
    .expect_err("活动作业取消后带失败信息应返回错误");
    lock(active()).remove(&key);
    assert_eq!(err.0.code(), "E_IO_FAILURE");
    assert!(err.to_string().contains("取消批删除失败"), "{err}");
}

#[test]
fn search_quick_open_and_in_file_require_open_vault() {
    let state = AppState::new();
    let err = search_quick_open_impl(
        &state,
        QuickOpenArgs {
            query: "a".into(),
            limit: None,
        },
    )
    .expect_err("快速打开未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
    let err = search_in_file_impl(
        &state,
        InFileArgs {
            rel_path: "a.md".into(),
            query: "x".into(),
            options: FindOptionsArg::default(),
        },
    )
    .expect_err("文件内查找未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

#[test]
fn search_history_clear_requires_global_db() {
    let err = crate::commands::search::search_history_clear_impl(&AppState::new())
        .expect_err("无全局库时清空历史应报错");
    assert_eq!(err.0.code(), "E_DB_ERROR");
}

#[test]
fn tag_tree_and_notes_require_open_vault() {
    let state = AppState::new();
    let err = tag_tree_impl(&state).expect_err("标签树未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
    let err = tag_notes_impl(
        &state,
        TagNotesArgs {
            tag_norm: "项目".into(),
            include_children: false,
        },
    )
    .expect_err("标签笔记未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

#[test]
fn index_stats_impl_reads_open_index_and_requires_open_vault() {
    let dir = tempfile::tempdir().expect("临时 Vault");
    let root = dir.path().to_path_buf();
    std::fs::create_dir_all(root.join(".knowlpad")).expect("建 .knowlpad");
    let pool = crate::storage::index::open(&root).expect("建索引库");
    let state = AppState::new();
    state.set_root(Some(root));
    state.set_index_db(Some(Arc::new(pool)));
    let stats = crate::commands::index::index_stats_impl(&state).expect("打开索引后统计应成功");
    assert_eq!(stats.files, 0);
    assert_eq!(stats.fts_rows, 0);
    let err = crate::commands::index::index_stats_impl(&AppState::new())
        .expect_err("未打开 Vault 应报错");
    assert_eq!(err.0.code(), "E_VAULT_NOT_OPEN");
}

#[test]
fn index_status_without_open_vault_is_not_ready() {
    let status = crate::commands::vault::index_status_impl(&AppState::new())
        .expect("关闭状态也应返回布局信息");
    assert!(!status.ready, "未打开 Vault 时不得宣称就绪");
    assert!(status.schema_version.is_none());
    assert!(status.warnings.is_empty());
}

/// 回收站清单被手工改坏/污染时，彻底删除与清空必须拒绝越界路径项（不触碰回收站外文件）。
/// 这是 `trash_empty` / `trash_delete_permanent` 此前缺失的“真实错误分支”负例（当前为领域层证据）。
#[test]
fn trash_empty_and_permanent_reject_manifest_entry_outside_trash_dir() {
    use kp_domain::trash_manifest::{append_commit, append_intent, TrashRecord};
    let dir = tempfile::tempdir().expect("临时 Vault");
    let root = dir.path();
    let rec = TrashRecord {
        id: "evil".into(),
        original_rel_path: "a.md".into(),
        is_dir: false,
        deleted_at_ms: 1,
        trash_rel_path: ".knowlpad/trash/../../outside.md".into(),
        batch: false,
    };
    append_intent(root, &rec).expect("写 intent");
    append_commit(root, &rec.id).expect("写 commit");
    let err = kp_domain::trash_remove::empty_trash(root).expect_err("越界清单项必须被拒绝");
    assert_eq!(err.code(), "E_PATH_OUTSIDE_VAULT");
    let err = kp_domain::trash_remove::delete_permanently(root, &rec.id)
        .expect_err("越界清单项必须被拒绝");
    assert_eq!(err.code(), "E_PATH_OUTSIDE_VAULT");
    assert!(!root.join("outside.md").exists(), "不得触碰回收站外的文件");
}
