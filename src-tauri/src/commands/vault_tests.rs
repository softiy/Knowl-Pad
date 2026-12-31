//! Vault 命令与生命周期的单元测试
//! （CODE-11：测试位于独立文件，不占用实现文件行数上限）

use super::*;
use crate::commands::vault_restore::*;
use std::path::Path;
use std::sync::Arc;

/// 建一个带全局库的 AppState（全局库落在独立临时目录）。
fn state_with_global() -> (tempfile::TempDir, AppState) {
    let cfg = tempfile::tempdir().expect("配置目录应可创建");
    let global = crate::storage::global::open(cfg.path()).expect("全局库应可打开");
    let state = AppState::new();
    state.set_global_db(Arc::new(global));
    (cfg, state)
}

#[test]
fn invalid_path_errors_without_creating_anything() {
    // AC-VAULT-02：路径不存在时必须报 E_VAULT_PATH_INVALID，且**不创建任何目录**
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let missing = base.path().join("not-there");
    let err = prepare_vault(&missing, false)
        .err()
        .expect("路径不存在必须报错");
    assert_eq!(err.code(), "E_VAULT_PATH_INVALID");
    assert!(!missing.exists(), "失败路径上不得创建目录");
}

#[test]
fn create_initializes_knowlpad_and_index_db() {
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("new-vault");
    let prepared = prepare_vault(&target, true).expect("新建应成功");
    assert!(target.join(".knowlpad").is_dir(), "应创建 .knowlpad/");
    assert!(
        target.join(".knowlpad").join("index.db").is_file(),
        "应创建索引库"
    );
    assert_eq!(prepared.display_name, "new-vault");
}

/// 路径存在但不是目录（普通文件）时，`prepare_vault` 无论 create 与否都必须拒绝且不覆盖文件。
#[test]
fn prepare_vault_rejects_existing_file_path_without_replacing_it() {
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let file = base.path().join("not-a-dir.md");
    std::fs::write(&file, b"KEEP").expect("写占位文件");
    for create_if_missing in [false, true] {
        let err = prepare_vault(&file, create_if_missing)
            .err()
            .expect("文件路径必须被拒绝");
        assert_eq!(
            err.code(),
            "E_VAULT_PATH_INVALID",
            "create={create_if_missing}"
        );
    }
    assert_eq!(
        std::fs::read(&file).expect("占位文件应仍在"),
        b"KEEP",
        "不得覆盖/删除既有文件"
    );
    assert!(
        !base.path().join(".knowlpad").exists(),
        "不得在父目录创建内部目录"
    );
}

#[cfg(unix)]
#[test]
fn knowlpad_dir_has_owner_only_permissions() {
    // FR-STORAGE-01：.knowlpad/ 权限为仅当前用户可读写（0700）
    use std::os::unix::fs::PermissionsExt;
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("perm-vault");
    let _prepared = prepare_vault(&target, true).expect("新建应成功");
    let mode = std::fs::metadata(target.join(".knowlpad"))
        .expect("应可读取目录元数据")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o700, "实际权限为 {mode:o}");
}

#[test]
fn activate_registers_in_global_and_sets_state() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-a");
    let prepared = prepare_vault(&target, true).expect("新建应成功");
    let info = activate_vault(&state, prepared).expect("激活应成功");

    assert!(info.vault_id.is_some(), "应注册到全局库");
    assert!(state.current_root().is_some());
    assert!(state.index_db().is_some());
    assert_eq!(state.current_vault_id(), info.vault_id);

    let global = state.global_db().expect("全局库应可用");
    let rows = crate::storage::global::list_vaults(&global).expect("列表应成功");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].display_name, "vault-a");
}

#[test]
fn switching_vault_closes_previous_and_keeps_both_registered() {
    // AC-VAULT-03（存储侧）：切换时前一个 Vault 的连接被关闭、状态被替换
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let a = base.path().join("vault-a");
    let b = base.path().join("vault-b");

    let info_a = activate_vault(&state, prepare_vault(&a, true).expect("准备 A")).expect("激活 A");
    let info_b = activate_vault(&state, prepare_vault(&b, true).expect("准备 B")).expect("激活 B");

    assert_ne!(info_a.root, info_b.root);
    assert_eq!(
        state
            .current_root()
            .map(|p| p.to_string_lossy().to_string()),
        Some(info_b.root.clone()),
        "状态应指向 B"
    );
    let global = state.global_db().expect("全局库应可用");
    assert_eq!(
        crate::storage::global::list_vaults(&global)
            .expect("列表应成功")
            .len(),
        2,
        "两个 Vault 都应留在注册表中"
    );
}

#[test]
fn current_vault_reflects_open_and_closed() {
    let (_cfg, state) = state_with_global();
    assert!(current_vault(&state).is_none(), "未打开时应为 None");
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-c");
    let prepared = prepare_vault(&target, true).expect("准备应成功");
    activate_vault(&state, prepared).expect("激活应成功");
    let info = current_vault(&state).expect("应返回当前 Vault");
    assert!(info.root.ends_with("vault-c"));
    close_current(&state);
    assert!(current_vault(&state).is_none(), "关闭后应为 None");
    assert!(state.index_db().is_none(), "关闭后索引库句柄应释放");
}

#[test]
fn remove_from_list_keeps_files_on_disk() {
    // AC-VAULT-04（命令侧）：移除注册记录后磁盘文件必须原样保留。
    // 断言口径按 PRD 原文：注册记录被删除；文件数 + 总字节 + 内容快照与移除前一致。
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-d");
    std::fs::create_dir_all(target.join("notes/sub")).expect("应可创建目录");
    std::fs::create_dir_all(target.join("assets")).expect("应可创建目录");
    std::fs::write(target.join("notes/a.md"), "# 保留我\n\n正文 A\n").expect("应可写笔记");
    std::fs::write(target.join("notes/sub/b.md"), "# 笔记 B\n\n正文 B\n").expect("应可写笔记");
    std::fs::write(target.join("root.md"), "# 根笔记").expect("应可写笔记");
    std::fs::write(target.join("assets/blob.bin"), [0u8, 159, 146, 150, 255])
        .expect("应可写二进制附件");

    let info =
        activate_vault(&state, prepare_vault(&target, false).expect("准备")).expect("激活应成功");
    let id = info.vault_id.expect("应有注册 id");

    // 移除前快照：用户内容（排除 .knowlpad 派生目录；索引库属于可重建数据，不是 AC 保护的「Vault 内容」）。
    let before = user_snapshot(&target);
    let before_files = before.len();
    let before_bytes: usize = before.values().map(Vec::len).sum();
    assert_eq!(before_files, 4, "前置条件：应有 4 个用户文件");
    assert!(before_bytes > 0, "前置条件：快照应含内容");

    let removed = remove_registered_vault(&state, id).expect("移除应成功");
    assert!(removed, "应确实删除注册记录");
    let global = state.global_db().expect("全局库应可用");
    let rows = crate::storage::global::list_vaults(&global).expect("列表应成功");
    assert!(
        rows.iter().all(|row| row.id != id),
        "注册记录应被删除：{rows:?}"
    );
    assert!(
        state.current_root().is_none() && state.index_db().is_none(),
        "移除当前 Vault 应同时关闭内存状态/索引库句柄（但不触碰磁盘）"
    );

    let after = user_snapshot(&target);
    let after_files = after.len();
    let after_bytes: usize = after.values().map(Vec::len).sum();
    assert_eq!(after_files, before_files, "移除前后文件数必须一致");
    assert_eq!(after_bytes, before_bytes, "移除前后总字节数必须一致");
    assert_eq!(
        after.keys().collect::<Vec<_>>(),
        before.keys().collect::<Vec<_>>(),
        "移除前后文件集合必须一致"
    );
    for (rel, bytes) in &before {
        assert_eq!(after.get(rel), Some(bytes), "{rel} 内容必须逐字节一致");
    }
    assert!(
        target.join(".knowlpad").is_dir(),
        "移除只删注册记录，连内部目录都不得删除"
    );
}
/// 模拟「进程重启」：仅清空内存态，**不**走 close_current（那是用户显式关闭语义）。
fn simulate_restart(state: &AppState) {
    state.set_index_db(None);
    state.set_root(None);
    state.set_current_vault_id(None);
}

#[test]
fn restore_reopens_last_vault() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-restore");
    let info = activate_vault(&state, prepare_vault(&target, true).expect("准备应成功"))
        .expect("激活应成功");
    let id = info.vault_id.expect("应有注册 id");

    simulate_restart(&state);
    assert!(state.current_root().is_none(), "重启后内存态应为空");
    let restored = match restore_last_vault(&state) {
        RestoreOutcome::Restored(info) => info,
        other => panic!("应恢复上次 Vault，实得 {other:?}"),
    };
    assert_eq!(restored.vault_id, Some(id), "恢复的应是同一个注册项");
    assert!(state.current_root().is_some(), "恢复后应处于打开状态");
    assert!(
        state.startup_vault_failure().is_none(),
        "成功恢复不得留下失效提示"
    );
}

#[test]
fn restore_skips_after_user_closed_vault() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-closed");
    activate_vault(&state, prepare_vault(&target, true).expect("准备应成功")).expect("激活应成功");
    close_current(&state); // 用户显式关闭 → 不应再自动恢复
    simulate_restart(&state);
    let outcome = restore_last_vault(&state);
    assert!(
        matches!(outcome, RestoreOutcome::NoRecord),
        "用户已关闭的 Vault 不应被恢复（且应区分出无记录），实得 {outcome:?}"
    );
    assert!(state.startup_vault_failure().is_none());
}

#[test]
fn restore_skips_missing_path_without_creating_dirs() {
    // AC-VAULT-02：路径失效时不得创建空目录，也不得崩溃。
    // 说明：此处直接构造「注册表指向不存在路径」的记录，而不是删除一个已打开的 Vault
    // （后者在 Windows 上会因索引库句柄未释放而删不掉——见审查发现 #8，另案修复）。
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let missing = base.path().join("vault-gone");
    let global = state.global_db().expect("全局库应可用");
    let id =
        crate::storage::global::upsert_vault(&global, &missing.to_string_lossy(), "已失效的库")
            .expect("注册应成功");
    crate::storage::global::set_last_vault(&global, id).expect("记录应成功");
    simulate_restart(&state);

    let outcome = restore_last_vault(&state);
    assert!(
        matches!(outcome, RestoreOutcome::PathUnavailable),
        "应区分出路径失效，实得 {outcome:?}"
    );
    assert!(!missing.exists(), "失效路径上不得创建任何目录");
    assert!(state.current_root().is_none(), "不得进入打开状态");

    // AC-VAULT-02：失败信息必须带名称/路径/原因，供 system_info 透出给欢迎页。
    let failure = state
        .startup_vault_failure()
        .expect("应记录启动失效 Vault 信息");
    assert_eq!(failure.vault_id, id);
    assert_eq!(failure.name, "已失效的库");
    assert_eq!(failure.abs_path, missing.to_string_lossy());
    assert_eq!(failure.reason, REASON_PATH_UNAVAILABLE);
    assert_eq!(
        failure.message,
        format!(
            "无法访问知识库「已失效的库」，路径「{}」不存在或不可访问",
            missing.to_string_lossy()
        )
    );
    // 不修改注册表：用户还能在列表里看到它并选择重新定位 / 移除。
    let global = state.global_db().expect("全局库应可用");
    let rows = crate::storage::global::list_vaults(&global).expect("列表应成功");
    assert!(rows.iter().any(|row| row.id == id), "注册记录必须保留");
}

#[test]
fn restore_respects_disabled_setting() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-nosrestore");
    activate_vault(&state, prepare_vault(&target, true).expect("准备应成功")).expect("激活应成功");
    let global = state.global_db().expect("全局库应可用");
    crate::storage::global::set_preference(
        &global,
        crate::storage::global::PREF_RESTORE_LAST,
        "false",
    )
    .expect("关闭开关应成功");

    simulate_restart(&state);
    let outcome = restore_last_vault(&state);
    assert!(
        matches!(outcome, RestoreOutcome::Disabled),
        "关闭开关后不应恢复（且应区分出未开启），实得 {outcome:?}"
    );
    assert!(
        state.startup_vault_failure().is_none(),
        "未开启恢复不是失败"
    );
}

/// 目录快照：相对路径 → 文件字节（用于逐字节比对）。
fn snapshot(root: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("目录应可读").flatten() {
            let path = entry.path();
            let file_type = entry.file_type().expect("应可读类型");
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .expect("应在根内")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.insert(rel, std::fs::read(&path).expect("应可读文件"));
            }
        }
    }
    out
}

#[test]
fn ac_vault_01_third_party_config_dir_is_byte_identical_after_open() {
    // AC-VAULT-01 的存储部分（PRD D-08 的 M1 口径）：
    // 「该配置目录内文件数量与内容与打开前**完全一致**（逐字节比对，对应 FR-STORAGE-02）」
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("third-party-vault");
    let obsidian = target.join(".obsidian");
    std::fs::create_dir_all(obsidian.join("plugins/deep")).expect("应可建目录");
    // 制造"任何误删/误改都会被发现"的内容：多文件、含二进制、含以 .kp-tmp- 开头的名字
    std::fs::write(obsidian.join("app.json"), br#"{"theme":"dark"}"#).expect("应可写");
    std::fs::write(obsidian.join("workspace.json"), b"{\"open\":[]}").expect("应可写");
    std::fs::write(
        obsidian.join("plugins/deep/binary.bin"),
        [0u8, 159, 146, 150, 255],
    )
    .expect("应可写");
    std::fs::write(
        obsidian.join(format!("{}.md", kp_domain::note_io::TEMP_PREFIX)),
        b"users own file with a temp-like name",
    )
    .expect("应可写");
    std::fs::write(target.join("note-a.md"), b"# A").expect("应可写");
    std::fs::write(target.join("note-b.md"), b"# B").expect("应可写");

    let before = snapshot(&obsidian);
    assert_eq!(before.len(), 4, "前置条件：应有 4 个文件");

    // 走**真实打开路径**（建 .knowlpad/、清理临时文件、打开索引库）
    let prepared = prepare_vault(&target, false).expect("打开应成功");
    drop(prepared);

    let after = snapshot(&obsidian);
    assert_eq!(
        after.keys().collect::<Vec<_>>(),
        before.keys().collect::<Vec<_>>(),
        "第三方配置目录的文件集合不得变化（含不得新增/删除）"
    );
    for (rel, bytes) in &before {
        assert_eq!(after.get(rel), Some(bytes), "{rel} 的内容必须逐字节一致");
    }
    assert!(
        target.join(".knowlpad").is_dir(),
        "同时应正确创建 .knowlpad/"
    );
}

/// 用户内容快照（排除 `.knowlpad/` 派生目录）：用于 AC-VAULT-04 的「Vault 目录及其全部内容」比对。
fn user_snapshot(root: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("目录应可读").flatten() {
            let path = entry.path();
            let file_type = entry.file_type().expect("应可读类型");
            if file_type.is_dir() {
                if path == root.join(crate::storage::INDEX_DIR_REL) {
                    continue;
                }
                stack.push(path);
            } else if file_type.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .expect("应在根内")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.insert(rel, std::fs::read(&path).expect("应可读文件"));
            }
        }
    }
    out
}

fn note_count(pool: &crate::storage::pool::DbPool) -> i64 {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT count(*) FROM file WHERE deleted = 0 AND kind = 'note'",
            [],
            |row| row.get(0),
        )
        .map_err(|err| kp_domain::error::AppError::db_with("数笔记", &err))
    })
    .expect("数笔记应成功")
}

#[test]
fn restore_reports_no_record_without_failure() {
    let (_cfg, state) = state_with_global();
    let outcome = restore_last_vault(&state);
    assert!(
        matches!(outcome, RestoreOutcome::NoRecord),
        "从未打开过 Vault 应返回无记录，实得 {outcome:?}"
    );
    assert!(
        state.startup_vault_failure().is_none(),
        "无记录不是失败，不得提示"
    );
}

#[test]
fn restore_reports_open_failure_without_touching_registry_or_disk() {
    // 路径存在但无法打开（这里用「.knowlpad 被普通文件占位」制造真实 prepare_vault 失败）。
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let target = base.path().join("vault-broken");
    std::fs::create_dir_all(&target).expect("应可建目录");
    std::fs::write(target.join(".knowlpad"), b"not a directory").expect("应可写占位文件");
    let before: Vec<String> = std::fs::read_dir(&target)
        .expect("应可读目录")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    let global = state.global_db().expect("全局库应可用");
    let id =
        crate::storage::global::upsert_vault(&global, &target.to_string_lossy(), "打开失败的库")
            .expect("注册应成功");
    crate::storage::global::set_last_vault(&global, id).expect("记录应成功");
    simulate_restart(&state);

    let outcome = restore_last_vault(&state);
    assert!(
        matches!(outcome, RestoreOutcome::OpenFailed),
        "应区分出打开失败，实得 {outcome:?}"
    );
    assert!(state.current_root().is_none(), "失败后不得进入打开状态");

    let failure = state
        .startup_vault_failure()
        .expect("应记录启动失效 Vault 信息");
    assert_eq!(failure.vault_id, id);
    assert_eq!(failure.name, "打开失败的库");
    assert_eq!(failure.abs_path, target.to_string_lossy());
    assert_eq!(failure.reason, REASON_OPEN_FAILED);
    assert_eq!(
        failure.message,
        format!(
            "无法访问知识库「打开失败的库」，路径「{}」存在但无法打开；请检查访问权限或重启应用后重试",
            target.to_string_lossy()
        )
    );
    // 不得修改注册表、不得动磁盘上的既有实体。
    let rows = crate::storage::global::list_vaults(&global).expect("列表应成功");
    assert!(rows.iter().any(|row| row.id == id), "注册记录必须保留");
    assert!(
        target.join(".knowlpad").is_file(),
        "占位文件必须保持原样（不得被替换成目录）"
    );
    let after: Vec<String> = std::fs::read_dir(&target)
        .expect("应可读目录")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(before.len(), after.len(), "失败路径不得创建任何新条目");
}

#[test]
fn startup_failure_is_cleared_by_opening_another_vault() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let missing = base.path().join("vault-gone");
    let global = state.global_db().expect("全局库应可用");
    let id = crate::storage::global::upsert_vault(&global, &missing.to_string_lossy(), "失效库")
        .expect("注册应成功");
    crate::storage::global::set_last_vault(&global, id).expect("记录应成功");
    simulate_restart(&state);
    assert!(matches!(
        restore_last_vault(&state),
        RestoreOutcome::PathUnavailable
    ));
    assert!(state.startup_vault_failure().is_some());

    // 用户从列表打开另一个可用 Vault → 旧失效提示不再适用。
    let other = base.path().join("vault-ok");
    activate_vault(&state, prepare_vault(&other, true).expect("准备应成功")).expect("激活应成功");
    assert!(
        state.startup_vault_failure().is_none(),
        "成功打开任意 Vault 后应清掉启动失效提示"
    );
}

#[test]
fn startup_failure_is_cleared_when_removed_or_relocated() {
    let (_cfg, state) = state_with_global();
    let base = tempfile::tempdir().expect("临时目录应可创建");
    let missing = base.path().join("vault-gone");
    let global = state.global_db().expect("全局库应可用");
    let id = crate::storage::global::upsert_vault(&global, &missing.to_string_lossy(), "失效库")
        .expect("注册应成功");
    crate::storage::global::set_last_vault(&global, id).expect("记录应成功");
    simulate_restart(&state);
    assert!(matches!(
        restore_last_vault(&state),
        RestoreOutcome::PathUnavailable
    ));

    // 另一个 id 的清理调用不得误清本失败记录。
    forget_startup_vault_failure(&state, id + 999);
    assert!(state.startup_vault_failure().is_some());

    // 「从列表移除」：仅删注册记录，失败提示随之清除。
    assert!(remove_registered_vault(&state, id).expect("移除应成功"));
    assert!(
        state.startup_vault_failure().is_none(),
        "移除失效 Vault 后应清掉启动提示"
    );
    assert!(!missing.exists(), "移除绝不创建目录");

    // 重新定位（真实命令 vault_relocate 走 activate_vault）同样清除提示。
    let id2 = crate::storage::global::upsert_vault(&global, &missing.to_string_lossy(), "失效库2")
        .expect("再次注册应成功");
    crate::storage::global::set_last_vault(&global, id2).expect("记录应成功");
    simulate_restart(&state);
    assert!(matches!(
        restore_last_vault(&state),
        RestoreOutcome::PathUnavailable
    ));
    let relocated = base.path().join("vault-relocated");
    activate_vault(&state, prepare_vault(&relocated, true).expect("准备应成功"))
        .expect("重新定位/激活应成功");
    assert!(
        state.startup_vault_failure().is_none(),
        "重新定位激活成功后应清掉启动提示"
    );
}

/// `vault_register_remove` 的命令体核心：无全局库必须报 `E_DB_ERROR`；不存在的 id 不是错误而是未命中。
#[test]
fn remove_registered_vault_requires_global_db_and_reports_missing_id() {
    let no_global = AppState::new();
    let err = remove_registered_vault(&no_global, 1).expect_err("无全局库必须报错");
    assert_eq!(err.code(), "E_DB_ERROR");
    let (_cfg, state) = state_with_global();
    let removed = remove_registered_vault(&state, 42_424).expect("不存在的 id 不应报错");
    assert!(!removed, "未命中应如实返回 false");
}

// ── AC-VAULT-03：两个真实 Vault（各 300 篇笔记）切换计时与切回一致性 ──────────

const SWITCH_NOTES: usize = 300;

fn write_switch_note(root: &Path, prefix: &str, i: usize) {
    let rel = format!("d{}/note-{i}.md", i % 10);
    let path = root.join(&rel);
    std::fs::create_dir_all(path.parent().expect("父目录")).expect("建目录");
    let next_dir = (i + 1) % 10;
    let next_note = (i + 1) % SWITCH_NOTES;
    let body = format!(
        "---\ntags: [switch/{prefix}]\n---\n\n# {prefix} 笔记 {i}\n\n\
         [[d{next_dir}/note-{next_note}]] 正文 {prefix}-{i}\n"
    );
    std::fs::write(&path, body).expect("写笔记");
}

fn build_switch_vault(prefix: &str) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("临时目录应可创建");
    let root = dir.path().to_path_buf();
    for i in 0..SWITCH_NOTES {
        write_switch_note(&root, prefix, i);
    }
    (dir, root)
}

/// 打开 Vault 并完成对账（真实链路：`prepare_vault` → `activate_vault` → `run_reconcile`）。
fn open_and_reconcile(state: &AppState, root: &Path) -> VaultInfo {
    let info =
        activate_vault(state, prepare_vault(root, false).expect("准备 Vault")).expect("激活 Vault");
    let pool = state.index_db().expect("索引库应已打开");
    run_reconcile(state, &pool, root, |_, _| {}).expect("对账应成功");
    info
}

fn current_root_string(state: &AppState) -> Option<String> {
    state
        .current_root()
        .map(|p| p.to_string_lossy().to_string())
}

fn fts_plain_text(pool: &crate::storage::pool::DbPool, rel_path: &str) -> String {
    pool.with_reader(|conn| {
        conn.query_row(
            "SELECT n.plain_text FROM note_fts n JOIN file f ON f.id = n.rowid \
             WHERE f.rel_path = ?1 AND f.deleted = 0",
            [rel_path],
            |row| row.get(0),
        )
        .map_err(|err| kp_domain::error::AppError::db_with("查 FTS", &err))
    })
    .expect("应能查到笔记全文")
}

/// FTS 的 plain_text 是分词后的文本（中文/符号间带空格），比较时去掉空白。
fn compact_text(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

#[test]
fn ac_vault_03_switch_real_vaults_under_two_seconds_and_back() {
    let (_cfg, state) = state_with_global();
    let (_guard_a, root_a) = build_switch_vault("A");
    let (_guard_b, root_b) = build_switch_vault("B");

    // 打开 A 并完成首次对账（切换前的既有状态，不计入切换耗时）。
    let info_a = open_and_reconcile(&state, &root_a);
    {
        let pool_a = state.index_db().expect("A 索引库应已打开");
        assert_eq!(
            note_count(&pool_a),
            SWITCH_NOTES as i64,
            "A 索引应含 300 篇"
        );
    } // 释放测试侧句柄，确保切换时 A 的连接真正关闭。

    // AC-VAULT-03 前提：A 中一篇笔记已编辑并刷盘（前端先 saveAll 再由本切换读盘验证），
    // 另有 5 个待处理文件已落盘但尚未对账/增量索引（模拟「索引队列中有 5 个待处理文件」）。
    let edited_rel = "d0/note-0.md";
    let edited_marker = "切库前已保存的编辑-A-UNIQUE";
    std::fs::write(
        root_a.join(edited_rel),
        format!("# 已编辑\n\n{edited_marker}\n"),
    )
    .expect("写已编辑笔记");
    for k in 0..5 {
        std::fs::write(
            root_a.join(format!("pending-{k}.md")),
            format!("# 待处理 {k}\n\nPENDING-A-{k}\n"),
        )
        .expect("写待处理笔记");
    }
    let disk_before_switch = std::fs::read_to_string(root_a.join(edited_rel)).expect("应可读");

    // 切换 A→B：真实路径 prepare_vault → activate_vault（checkpoint A + 释放连接 + 打开 B 索引）
    // → run_reconcile（真实命令由 reconcile_after_open 后台执行；这里同步等待以覆盖完整切换耗时）。
    let started = std::time::Instant::now();
    let info_b = open_and_reconcile(&state, &root_b);
    let switch_ms = started.elapsed();
    let ab_samples = vec![switch_ms];
    assert_ne!(info_a.root, info_b.root, "A→B 必须切到不同的 Vault");
    assert_eq!(
        current_root_string(&state),
        Some(info_b.root.clone()),
        "切换后状态应指向 B"
    );
    {
        let pool_b = state.index_db().expect("B 索引库应已打开");
        assert_eq!(
            note_count(&pool_b),
            SWITCH_NOTES as i64,
            "B 索引应含 300 篇"
        );
    } // 切回 A 前释放测试侧句柄，验证 B 连接同样可正常关闭。
    println!(
        "AC-VAULT-03 switch A->B elapsed_ms={} notes={SWITCH_NOTES}",
        switch_ms.as_millis()
    );
    // 切回 A：内容（含切库前已保存的编辑）与索引（300 + 5 个待处理文件补齐、编辑已重索引）均正确。
    let started_back = std::time::Instant::now();
    let info_a2 = open_and_reconcile(&state, &root_a);
    let back_ms = started_back.elapsed();
    let ba_samples = vec![back_ms];
    assert_eq!(info_a2.root, info_a.root, "切回后应重新激活 A");
    assert_eq!(
        current_root_string(&state),
        Some(info_a.root.clone()),
        "切回后状态应重新指向 A"
    );
    assert_eq!(
        std::fs::read_to_string(root_a.join(edited_rel)).expect("应可读"),
        disk_before_switch,
        "切回 A 后磁盘内容必须与切库前一致（未被切换破坏）"
    );
    {
        let pool_a2 = state.index_db().expect("A 索引库应重新打开");
        assert_eq!(
            note_count(&pool_a2),
            (SWITCH_NOTES + 5) as i64,
            "切回 A 后 5 个待处理文件应被对账补齐进索引"
        );
        let plain_text = fts_plain_text(&pool_a2, edited_rel);
        assert!(
            compact_text(&plain_text).contains(&compact_text(edited_marker)),
            "切回 A 后索引内容应包含切库前保存的编辑：{plain_text}"
        );
    }
    println!(
        "AC-VAULT-03 switch B->A elapsed_ms={} notes={}",
        back_ms.as_millis(),
        SWITCH_NOTES + 5
    );

    assert_switch_median_under_two_seconds(&state, &root_a, &root_b, ab_samples, ba_samples);
}

/// AC-VAULT-03 计时稳健性：CI Windows runner 并发跑 400+ 测试时，单次调度抖动可让一次切换越过
/// 2s 红线（实测 2.065s，而本机/空载约 0.07–0.5s）。再测 2 个往返、取 3 次**中位数**断言 <2s 并
/// 打印全部样本；真实性能回归（普遍 >2s）仍会让中位数失败。
fn assert_switch_median_under_two_seconds(
    state: &AppState,
    root_a: &Path,
    root_b: &Path,
    mut ab_samples: Vec<std::time::Duration>,
    mut ba_samples: Vec<std::time::Duration>,
) {
    for _ in 0..2 {
        let t = std::time::Instant::now();
        open_and_reconcile(state, root_b);
        ab_samples.push(t.elapsed());
        let t = std::time::Instant::now();
        open_and_reconcile(state, root_a);
        ba_samples.push(t.elapsed());
    }
    let median = |mut v: Vec<std::time::Duration>| {
        v.sort();
        v[v.len() / 2]
    };
    let ab_median = median(ab_samples.clone());
    let ba_median = median(ba_samples.clone());
    println!(
        "AC-VAULT-03 switch samples A->B={:?} B->A={:?} median A->B={}ms B->A={}ms",
        ab_samples.iter().map(|d| d.as_millis()).collect::<Vec<_>>(),
        ba_samples.iter().map(|d| d.as_millis()).collect::<Vec<_>>(),
        ab_median.as_millis(),
        ba_median.as_millis()
    );
    assert!(
        ab_median < std::time::Duration::from_secs(2),
        "AC-VAULT-03：A→B 切换 3 次中位数 {ab_median:?} 必须 < 2s（样本 {ab_samples:?}）"
    );
    assert!(
        ba_median < std::time::Duration::from_secs(2),
        "AC-VAULT-03：B→A 切回 3 次中位数 {ba_median:?} 必须 < 2s（样本 {ba_samples:?}）"
    );
}
