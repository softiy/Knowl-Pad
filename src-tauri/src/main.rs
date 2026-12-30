#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![allow(dependency_on_unit_never_type_fallback)]
mod commands;
mod error_wrapper;
mod index_bulk;
mod index_bulk_prepare;
mod index_engine;
#[cfg(test)]
mod index_engine_tests;
// 分项计时（只测量、缺省关闭）：非 test-only —— 生产构建里也在，插桩点是"关掉即几乎零开销"。
// 生产只用到 start/stop/count_file；**控制与读取 API**（enable/reset/ms/all_ms/files/PHASE_NAMES）
// 由 D25 的分项计时用例消费，故只在非 test 构建里豁免 dead_code（不是全局豁免）。
#[cfg_attr(not(test), allow(dead_code))]
mod index_profile;
#[cfg(test)]
mod index_reliability_tests;
mod index_resolve;
// 扫描侧（遍历/元信息/命名/指纹）—— 从 index_engine 拆出（CODE-11 硬上限）
mod index_scan;
// 索引写入路径的全部缓存 SQL（集中一处，便于用用例钉住 rusqlite 语句缓存的容量）
mod index_sql;
mod index_tag_batch;
mod index_tag_lookup;
mod index_watch;
mod index_watch_events;
mod index_watch_paths;
mod index_watch_poll;
#[cfg(test)]
mod index_watch_tests;
// 写入侧（把 ParsedNote 落进派生表）—— 从 index_engine 拆出（CODE-11 硬上限）
#[cfg(test)]
mod ac_rel_02_tests;
#[cfg(test)]
mod ac_vault_01_tests;
mod app_paths;
#[cfg(test)]
mod index_cancel_tests;
mod index_write;
mod logging;
mod navigation_guard;
#[cfg(test)]
mod nfr_perf_11_tests;
#[cfg(test)]
mod perf_calib_tests;
#[cfg(test)]
mod perf_d25_tests;
#[cfg(test)]
mod perf_nfr_05_tests;
mod platform;
#[cfg(test)]
mod quick_open_cache_tests;
mod state;
mod storage;
use commands::attach::{
    attachment_import, attachment_open, attachment_paste_image, attachment_search_by_name,
    attachment_unreferenced_list,
};
use commands::file::{file_list_dir, file_stat, file_tree, file_validate_name};
use commands::file_write::{
    file_delete, file_move, file_rename, file_reveal, folder_create, note_create,
};
use commands::graph::{graph_full, graph_local};
use commands::index::{index_cancel, index_rebuild, index_signature_get, index_stats};
use commands::internal_data::{internal_data_preview, internal_data_reset};
use commands::link::{
    link_ambiguous_list, link_backlinks, link_headings, link_orphan_list, link_outgoing,
};
use commands::link_format::link_format_preview;
use commands::link_list::link_dangling_list;
use commands::link_resolve::link_resolve_ambiguous;
use commands::link_rewrite::{link_rewrite_apply, link_rewrite_preview};
use commands::link_rewrite_store::link_rewrite_rollback;
use commands::link_unlinked::{link_unlinked_convert_preview, link_unlinked_mentions};
use commands::note::{note_read, note_write};
use commands::search::{
    replace_in_file, search_fulltext, search_history_clear, search_history_get, search_in_file,
    search_quick_open,
};
use commands::settings::{preference_get, preference_set, vault_state_get, vault_state_set};
use commands::system::{open_external, ping, system_info};
use commands::tag::{tag_notes, tag_tree};
use commands::tag_delete::{tag_delete_apply, tag_delete_preview};
use commands::tag_rewrite::{tag_rename_apply, tag_rename_preview};
use commands::trash::{
    trash_cleanup_expired, trash_delete_permanent, trash_empty, trash_list, trash_restore,
};
use commands::trash_batch::{trash_delete_batch, trash_delete_cancel};
use commands::vault::{
    index_status, vault_close, vault_create, vault_current, vault_list, vault_open, vault_pin,
    vault_register_remove, vault_relocate, vault_rename,
};
use state::AppState;

/// 启动恢复上次 Vault，并按可区分结果决定后续动作（AC-VAULT-02 / FR-VAULT-08）。
///
/// 失败/路径失效不阻断启动，也绝不创建目录；失效信息已由 `restore_last_vault` 记入 AppState，
/// 欢迎页经 `system_info.lastVaultUnavailable` 自动显示提示与「重新定位 / 从列表移除」。
fn restore_last_vault_on_startup(app: &tauri::App) {
    use commands::vault_restore::{restore_last_vault, RestoreOutcome};
    use tauri::Manager;
    match restore_last_vault(&app.state::<AppState>()) {
        RestoreOutcome::Restored(info) => {
            tracing::info!(vault_id = ?info.vault_id, "启动恢复上次 Vault 完成");
            commands::vault::reconcile_after_open(&app.state::<AppState>(), app.handle());
        }
        // 路径失效/打开失败：只留诊断日志（不记 Vault 绝对路径，D-68 Q6）；
        // 用户可见文案由 AppState → system_info 透出，不在日志里重复路径/名称。
        RestoreOutcome::PathUnavailable => {
            tracing::warn!("上次 Vault 路径已失效，等待用户在欢迎页重新定位或移除");
        }
        RestoreOutcome::OpenFailed => {
            tracing::warn!("上次 Vault 无法打开，等待用户在欢迎页重新定位或移除");
        }
        RestoreOutcome::Disabled | RestoreOutcome::NoRecord | RestoreOutcome::Unavailable => {}
    }
}

/// 启动期装配：日志 → 全局库 → 恢复上次 Vault → smoke 自检。
///
/// 抽取自 `fn main` 的 `.setup` 闭包：CODE-11 的函数级上限是 100 SLOC，原 `fn main` 已到 131。
/// 返回类型与 Tauri 的 setup 闭包一致，因此可以直接作为闭包体调用。
fn setup_app(app: &mut tauri::App, smoke: bool) -> Result<(), Box<dyn std::error::Error>> {
    // 分词词典**不再在启动时预热**（2026-12-17 基线内存优化，D-54 / DEBT-51）：
    // jieba 词典常驻约 30MB（Rust 主进程 84–88MB → 约 47–58MB）。改为**打开/恢复 Vault 时**后台预热
    // （见 commands/vault.rs::reconcile_after_open）：停在 Vault 列表不占词典内存；打开 Vault 后首次搜索
    // 仍按原体验已预热（NFR-PERF-04/AC-SEARCH-01 不受影响）；首次索引冷启动仍可能等词典加载（≈0.5s 一次）。
    // 全局库（global.db）：配置目录必须经 Tauri path API 取得（PRD §2.4 实现约束）
    {
        use tauri::Manager;
        match app.path().app_config_dir() {
            Ok(dir) => {
                // 调试构建可用 `KP_CONFIG_DIR` 覆盖（测试隔离；release 忽略该变量 —— 见 app_paths 的模块头）
                let dir = app_paths::resolve_config_dir(dir);
                // 但**日志失败不得阻断存储层**——两者是独立的降级单元。
                if let Err(err) = logging::init(&dir.join("logs")) {
                    eprintln!("日志初始化失败（继续运行）：{err}");
                } else if logging::is_initialized() {
                    tracing::info!(
                        version = env!("CARGO_PKG_VERSION"),
                        platform = std::env::consts::OS,
                        "Knowl Pad 启动"
                    );
                }
                // FR-GLOBAL-01 / DEBT-20：**保留原文件**后重建，并把恢复信息交给前端提示一次。
                // DEBT-41：锁库/暂不可用先做有界等待+有限重试（≤3×700ms），不再拖 30s，也不静默降级。
                match storage::global_startup::open_global_startup(&dir) {
                    storage::global_startup::GlobalStartupOutcome::Ready(opened) => {
                        let pool = opened.pool;
                        if let Some(recovery) = opened.outcome.recovery() {
                            tracing::warn!(
                                preserved = ?recovery.preserved_file,
                                reason = %recovery.reason,
                                "全局库已重建（原文件已保留）"
                            );
                            app.state::<AppState>().set_global_recovery(recovery);
                        }
                        match storage::diagnostics(&pool) {
                            Ok(info) => tracing::info!(
                                db_file = %info.path.file_name().unwrap_or_default().to_string_lossy(),
                                journal_mode = %info.journal_mode,
                                foreign_keys = info.foreign_keys,
                                fts5 = info.fts5,
                                compile_options = info.compile_option_count,
                                "全局库已就绪"
                            ),
                            Err(err) => tracing::warn!(error = %err, "全局库诊断失败"),
                        }
                        if let Err(err) = storage::global::record_startup(&pool) {
                            tracing::warn!(error = %err, "启动记录写入失败（不影响使用）");
                        }
                        app.state::<AppState>()
                            .set_global_db(std::sync::Arc::new(pool));
                        // FR-VAULT-06：恢复上次打开的 Vault（失败或路径失效都不阻断启动，
                        // 且绝不创建目录——AC-VAULT-02）
                        restore_last_vault_on_startup(app);
                        tracing::debug!(
                            ready = app.state::<AppState>().global_db().is_some(),
                            "全局库句柄已登记"
                        );
                    }
                    // FR-GLOBAL-01：全局库不可用不崩溃、不丢笔记；DEBT-41 改成带原因的可见降级。
                    storage::global_startup::GlobalStartupOutcome::Degraded(failure) => {
                        tracing::error!(
                            attempts = failure.attempts,
                            waited_ms = failure.waited_ms,
                            error = %failure.reason,
                            detail = failure.detail.as_deref().unwrap_or(""),
                            "全局库启动有界等待耗尽：以默认配置继续；偏好与上次 Vault 本次未加载"
                        );
                        app.state::<AppState>().set_global_startup_degraded(failure);
                    }
                }
            }
            Err(err) => tracing::warn!(error = %err, "无法取得配置目录，跳过全局库"),
        }
    }
    if smoke {
        use tauri::Manager;
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            loop {
                if let Some(win) = handle.get_webview_window("main") {
                    let visible = win.is_visible().unwrap_or(false);
                    println!("KP_SMOKE_OK window=main visible={visible}");
                    handle.exit(0);
                    return;
                }
                if std::time::Instant::now() > deadline {
                    eprintln!("KP_SMOKE_FAIL: main window not created within 20s");
                    handle.exit(1);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        });
    }
    Ok(())
}

fn main() {
    let smoke = std::env::var("KP_SMOKE").is_ok();
    tauri::Builder::default()
        .setup(move |app| setup_app(app, smoke))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(navigation_guard::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            preference_get,
            preference_set,
            vault_state_get,
            vault_state_set,
            ping,
            system_info,
            internal_data_preview,
            internal_data_reset,
            open_external,
            note_create,
            folder_create,
            file_rename,
            file_move,
            file_delete,
            file_reveal,
            file_tree,
            file_list_dir,
            file_stat,
            file_validate_name,
            attachment_import,
            attachment_open,
            attachment_paste_image,
            attachment_search_by_name,
            attachment_unreferenced_list,
            note_read,
            note_write,
            vault_open,
            vault_create,
            vault_current,
            vault_list,
            vault_register_remove,
            vault_pin,
            vault_rename,
            vault_relocate,
            index_status,
            link_backlinks,
            graph_full,
            graph_local,
            link_outgoing,
            link_dangling_list,
            link_ambiguous_list,
            link_orphan_list,
            link_headings,
            link_format_preview,
            link_rewrite_preview,
            link_rewrite_apply,
            link_rewrite_rollback,
            link_unlinked_mentions,
            link_unlinked_convert_preview,
            link_resolve_ambiguous,
            index_signature_get,
            index_stats,
            index_rebuild,
            index_cancel,
            vault_close,
            search_fulltext,
            search_quick_open,
            search_in_file,
            replace_in_file,
            search_history_get,
            search_history_clear,
            tag_tree,
            tag_notes,
            tag_rename_preview,
            tag_rename_apply,
            tag_delete_preview,
            tag_delete_apply,
            trash_list,
            trash_restore,
            trash_delete_permanent,
            trash_empty,
            trash_cleanup_expired,
            trash_delete_batch,
            trash_delete_cancel
        ])
        .run(tauri::generate_context!())
        .expect("error while running Knowl Pad");
}
#[cfg(test)]
mod appendix_b_tests;
#[cfg(test)]
mod m0_stub_tests {
    use super::*;
    /// 平台大小写标志：**既要与文档契约一致，也要与文件系统的实际行为一致**。
    ///
    /// 审计 T-11：此前这条叫 `platform_flag_is_defined`，正文只有 `let _ = platform::case_insensitive_fs();`
    /// —— **零断言**：函数返回什么、甚至被改成常量 false，都不会有人发现。
    ///
    /// 这里补两条互补的断言：
    ///  ① 契约：文档写明"Windows/macOS 默认大小写不敏感，其余按敏感处理"；
    ///  ② **行为**：在临时目录里建一个小写文件，再用全大写去 stat —— 标志必须与真实结果一致。
    ///     只做 ① 会退化成同义反复（照抄实现），② 才验证了这个标志**存在的意义**。
    #[test]
    fn case_insensitive_flag_agrees_with_the_filesystem() {
        let flag = platform::case_insensitive_fs();
        assert_eq!(
            flag,
            cfg!(any(target_os = "windows", target_os = "macos")),
            "平台大小写标志与文档契约不符（见 src/platform/mod.rs 的文档）"
        );

        // macOS 的卷可能被格式化为大小写敏感（此时标志偏保守，属已知口径）—— 那里跳过行为断言。
        if cfg!(target_os = "macos") {
            return;
        }
        let dir = tempfile::tempdir().expect("临时目录应可创建");
        std::fs::write(dir.path().join("case_probe.md"), b"x").expect("应可写");
        let seen_with_other_case = std::fs::metadata(dir.path().join("CASE_PROBE.MD")).is_ok();
        assert_eq!(
            flag, seen_with_other_case,
            "标志与实际文件系统行为不一致（标志={flag}，换大小写后能找到={seen_with_other_case}）：\
             这个标志决定路径比较要不要忽略大小写，猜错的后果是「同一文件被当成两个」"
        );
    }
    #[test]
    fn storage_constants_are_stable() {
        assert_eq!(storage::INDEX_DIR_REL, ".knowlpad");
        assert_eq!(storage::INDEX_DB_REL, ".knowlpad/index.db");
    }
    #[test]
    fn vault_root_lifecycle() {
        let state = AppState::new();
        assert!(state.current_root().is_none(), "未打开 Vault 时应为空");
        let dir = tempfile::tempdir().unwrap();
        state.set_root(Some(dir.path().to_path_buf()));
        assert!(state.current_root().is_some(), "打开 Vault 后应有值");
        state.set_root(None);
        assert!(state.current_root().is_none(), "关闭后应再次为空");
    }
}
