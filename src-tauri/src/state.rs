use crate::storage::pool::DbPool;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// AC-VAULT-02 / FR-VAULT-08：本次启动恢复上次 Vault 失败时留给欢迎页的一次性信息。
///
/// 为什么放 AppState 而不是事件：恢复发生在 webview 就绪**之前**，事件会丢；
/// 由 `system_info` 在欢迎页挂载时读一次。正常启动恒 None；用户重新定位 / 移除 /
/// 打开任意 Vault 成功后清除，避免旧提示阴魂不散。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupVaultFailure {
    /// 注册记录 id（来自全局库 `vault.id`；用于「重新定位 / 从列表移除」）。
    pub vault_id: i64,
    /// 注册的显示名（AC 原文的「名称」）。
    pub name: String,
    /// 注册的绝对路径（AC 原文的「路径」）。
    pub abs_path: String,
    /// 机器可读原因：`path_unavailable` / `open_failed`（前端不依赖文案做判断）。
    pub reason: &'static str,
    /// 面向用户的中文文案（含名称与路径；AC-VAULT-02 原文口径）。
    pub message: String,
}

/// 应用状态：当前打开的 Vault 根（M0 仅最小实现，M1 扩展为连接池/队列/取消令牌）。
#[derive(Default)]
pub struct AppState {
    vault_root: Mutex<Option<PathBuf>>,
    /// 全局库连接池（M1 PR-1 接入；打开失败时为 None，应用以默认配置继续，FR-GLOBAL-01）。
    global_db: Mutex<Option<Arc<DbPool>>>,
    /// 全局库在本次启动的**恢复信息**（FR-GLOBAL-01 / DEBT-20）：只在"损坏后重建"时有值，
    /// 供 `system_info` 让前端提示一次；正常启动恒 None（不得产生噪声）。
    global_recovery: Mutex<Option<crate::storage::global::GlobalRecovery>>,
    /// AC-VAULT-02 / FR-VAULT-08：上次 Vault 恢复失败（缺路径/打开失败）时留给欢迎页的一次性信息。
    startup_vault_failure: Mutex<Option<StartupVaultFailure>>,
    /// DEBT-41：启动等待耗尽后全局库不可用的原因；供 system_info 给非模态提示。
    global_startup_degraded: Mutex<Option<crate::storage::global_startup::GlobalStartupFailure>>,
    /// 当前 Vault 的索引库连接池（M1 PR-2 接入；未打开 Vault 时为 None）。
    index_db: Mutex<Option<Arc<DbPool>>>,
    /// 当前 Vault 在全局库中的注册 id（未注册或全局库不可用时为 None）。
    current_vault_id: Mutex<Option<i64>>,
    /// 索引取消请求（FR-VAULT-09 / AC-VAULT-05）；由 index_cancel 置位、索引循环在批间检查并清除。
    index_cancel: AtomicBool,
    /// DEBT-50：全量对账 / 手动重建共用一把串行锁（排队语义，E_INDEX_BUSY 的排队替代）。
    index_run: Mutex<()>,
    /// 索引是否**可用**（M3 复核 M3-8：`IndexStatus.ready` 此前恒为 true）。
    ///
    /// 判据来自存储层自己的重建判定（`RebuildOutcome::Untouched` 表示索引文件被保留、
    /// 即确实建立过；`Fresh`/`Rebuilt` 表示刚被新建或丢弃重建，此时索引还是空的）。
    index_ready: AtomicBool,
    /// **最近一次索引的非致命警告**（SEC-03 / 勘误 D-46：超时/超限被跳过的文件必须可见）。
    ///
    /// 为什么是状态而不是事件载荷：`kp://index/completed` 的字段集合由 PRD §5.4 定死（EVT-03，
    /// 不得新增未定义字段）；而警告需要"本轮索引结束后仍能查询"，所以落在这里由 `index_status` 透出。
    index_warnings: Mutex<Vec<String>>,
    /// 当前 Vault 的文件监听句柄（M3 WP5）；关闭 Vault 或重新打开时替换/停止。
    watcher: Mutex<Option<crate::index_watch::WatcherHandle>>,
    /// 该句柄监听的 Vault 根（M3 复核 blocker 修复）：
    /// 只有带上 root 才能区分「同一个 Vault 重开」与「切换到另一个 Vault」。
    watcher_root: Mutex<Option<PathBuf>>,
    /// 轮询回退线程的停止标志（审计 T-21）：取消谓词曾写死 `|| false`、句柄又被丢掉 → 降级后永不停；
    /// 现在与 watcher 同生命周期（stop_watcher 置位）。
    fallback_stop: Mutex<Option<Arc<std::sync::atomic::AtomicBool>>>,
    // 改写预览缓存与操作登记（技术方案 §6.1.1：preview_id → 明细，TTL 10 分钟，执行时一次性消费；
    // 操作登记供 link_rewrite_rollback 回滚）。类型定义在 commands::link_rewrite_store。
    previews: Mutex<HashMap<String, crate::commands::link_rewrite_store::StoredPreview>>,
    operations: Mutex<HashMap<String, crate::commands::link_rewrite_store::StoredOperation>>,
}

impl AppState {
    pub fn previews_lock(
        &self,
    ) -> &Mutex<HashMap<String, crate::commands::link_rewrite_store::StoredPreview>> {
        &self.previews
    }

    pub fn operations_lock(
        &self,
    ) -> &Mutex<HashMap<String, crate::commands::link_rewrite_store::StoredOperation>> {
        &self.operations
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// 记录全局库句柄（启动时调用）。
    pub fn set_global_db(&self, pool: Arc<DbPool>) {
        if let Ok(mut guard) = self.global_db.lock() {
            *guard = Some(pool);
        }
    }

    /// 全局库句柄（尚未就绪时返回 None）。
    pub fn global_db(&self) -> Option<Arc<DbPool>> {
        self.global_db.lock().ok().and_then(|guard| guard.clone())
    }

    /// 记录"本次启动重建过全局库"（启动路径调用一次；正常启动不调用）。
    pub fn set_global_recovery(&self, recovery: crate::storage::global::GlobalRecovery) {
        if let Ok(mut guard) = self.global_recovery.lock() {
            *guard = Some(recovery);
        }
    }

    /// 本次启动的全局库恢复信息（没有重建时为 None）。
    pub fn global_recovery(&self) -> Option<crate::storage::global::GlobalRecovery> {
        self.global_recovery
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// 记录启动降级（DEBT-41）；有值 = 本次会话偏好/上次 Vault 未加载。
    pub fn set_global_startup_degraded(
        &self,
        failure: crate::storage::global_startup::GlobalStartupFailure,
    ) {
        if let Ok(mut guard) = self.global_startup_degraded.lock() {
            *guard = Some(failure);
        }
    }

    pub fn global_startup_degraded(
        &self,
    ) -> Option<crate::storage::global_startup::GlobalStartupFailure> {
        self.global_startup_degraded
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// 记录本次启动恢复上次 Vault 失败（仅恢复路径调用；正常启动不调用）。
    pub fn set_startup_vault_failure(&self, failure: StartupVaultFailure) {
        if let Ok(mut guard) = self.startup_vault_failure.lock() {
            *guard = Some(failure);
        }
    }

    /// 本次启动恢复上次 Vault 的失败信息（无失败时为 None）。
    pub fn startup_vault_failure(&self) -> Option<StartupVaultFailure> {
        self.startup_vault_failure
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// 清除启动恢复失败信息（重新定位/移除/打开成功/新一轮恢复尝试前调用）。
    pub fn clear_startup_vault_failure(&self) {
        if let Ok(mut guard) = self.startup_vault_failure.lock() {
            *guard = None;
        }
    }

    /// 记录/清除当前 Vault 的索引库句柄（关闭 Vault 时传 None）。
    /// 写入索引可用标记（由打开 Vault 与全量重建两条路径调用）。
    pub fn set_index_ready(&self, ready: bool) {
        self.index_ready.store(ready, Ordering::SeqCst);
    }

    /// 索引当前是否可用。
    pub fn index_ready(&self) -> bool {
        self.index_ready.load(Ordering::SeqCst)
    }

    pub fn set_index_db(&self, pool: Option<Arc<DbPool>>) {
        if let Ok(mut guard) = self.index_db.lock() {
            *guard = pool;
        }
    }

    /// 当前 Vault 的索引库句柄（未打开 Vault 时返回 None）。
    pub fn index_db(&self) -> Option<Arc<DbPool>> {
        self.index_db.lock().ok().and_then(|guard| guard.clone())
    }

    /// 请求取消当前索引（幂等）。
    pub fn request_index_cancel(&self) {
        self.index_cancel.store(true, Ordering::SeqCst);
    }

    /// 索引循环检查取消请求，并在读取时清除（避免影响下一次索引）。
    pub fn take_index_cancel(&self) -> bool {
        self.index_cancel.swap(false, Ordering::SeqCst)
    }

    /// DEBT-50：串行化全量索引入口。调用方在整段工作期间持 guard；并发入口会等待而非交错。
    pub fn lock_index_run(&self) -> std::sync::MutexGuard<'_, ()> {
        self.index_run
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// 记录最近一次索引的警告（**覆盖**而不是追加：只反映本轮；打开新 Vault / 新一轮对账开始前先清空）。
    pub fn set_index_warnings(&self, warnings: Vec<String>) {
        if let Ok(mut guard) = self.index_warnings.lock() {
            *guard = warnings;
        }
    }

    /// 最近一次索引的警告（未打开 Vault 或尚未跑过索引时为空）。
    pub fn index_warnings(&self) -> Vec<String> {
        self.index_warnings
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// 记录监听句柄与它监听的 root（替换旧的会先停止它）。
    pub fn set_watcher(&self, handle: crate::index_watch::WatcherHandle, root: PathBuf) {
        if let Ok(mut guard) = self.watcher.lock() {
            if let Some(old) = guard.take() {
                old.stop();
            }
            *guard = Some(handle);
        }
        if let Ok(mut guard) = self.watcher_root.lock() {
            *guard = Some(root);
        }
    }

    /// 当前监听指向的 Vault 根。
    pub fn watcher_root(&self) -> Option<PathBuf> {
        self.watcher_root.lock().ok().and_then(|g| g.clone())
    }

    /// 是否**已经**为这个 root 起了监听。
    ///
    /// M3 复核 blocker：此前只有不带 root 的 `has_watcher()`，打开第二个 Vault 时
    /// 会被误判为"已在监听"，于是新 Vault 永不启动监听、旧 watcher 继续写旧库。
    pub fn has_watcher_for(&self, root: &std::path::Path) -> bool {
        self.watcher_root().map(|r| r == root).unwrap_or(false)
            && self.watcher.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// 停止监听（关闭或**切换** Vault 时调用）。
    /// 登记轮询回退线程的停止标志（审计 T-21）。
    pub fn set_fallback_stop(&self, flag: Arc<std::sync::atomic::AtomicBool>) {
        if let Ok(mut guard) = self.fallback_stop.lock() {
            *guard = Some(flag);
        }
    }

    pub fn stop_watcher(&self) {
        // 轮询回退线程也必须停（审计 T-21）。
        if let Ok(mut guard) = self.fallback_stop.lock() {
            if let Some(flag) = guard.take() {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        if let Ok(mut guard) = self.watcher.lock() {
            if let Some(old) = guard.take() {
                old.stop();
            }
        }
        if let Ok(mut guard) = self.watcher_root.lock() {
            *guard = None;
        }
    }

    /// 记录当前 Vault 的注册 id。
    pub fn set_current_vault_id(&self, id: Option<i64>) {
        if let Ok(mut guard) = self.current_vault_id.lock() {
            *guard = id;
        }
    }

    /// 当前 Vault 的注册 id。
    pub fn current_vault_id(&self) -> Option<i64> {
        self.current_vault_id.lock().ok().and_then(|guard| *guard)
    }

    pub fn set_root(&self, root: Option<PathBuf>) {
        if let Ok(mut guard) = self.vault_root.lock() {
            *guard = root;
        }
    }

    /// 当前 Vault 根（未打开时为 None）。
    pub fn current_root(&self) -> Option<PathBuf> {
        self.vault_root.lock().ok().and_then(|g| g.clone())
    }
}

#[cfg(test)]
#[path = "state_tests.rs"]
mod tests;
