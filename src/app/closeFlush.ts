//! 关窗刷盘（P1-06 / AC-EDITOR-03 的窗口关闭路径）：
//! 用户关窗时先同步 preventDefault 拦住 Tauri 的默认销毁，await 全部缓冲保存 + 偏好队列 flush，
//! 成功后才调用 window.destroy() 真正关闭；保存失败则保留窗口并把错误留在可见处（buffer.error）与记录里。
//!
//! 为什么拆成「纯逻辑 handler + 可注入 install」：
//! - Tauri 的 onCloseRequested 只在真实 WebView 里可用，单测必须能验证顺序/失败语义而不触达 Rust；
//! - 非 Tauri 环境（单测、纯浏览器 `pnpm dev`）安装时安全降级为 no-op，不阻断启动；
//! - 单例 install 防止重复注册（否则一次关窗会触发多轮保存/销毁）。
import { asKpError } from '@core/ipc/errors';

/** Tauri `CloseRequestedEvent` 的最小形状（只依赖 preventDefault，便于纯逻辑单测）。 */
export interface CloseRequestEvent {
  preventDefault(): void;
}

/** 保存后仍未落盘或写入失败的缓冲项。 */
export interface PendingWrite {
  relPath: string;
  error: string | null;
}

/** 关窗刷盘的纯逻辑依赖（全部可注入）。 */
export interface CloseFlushDeps {
  /** 保存全部缓冲（对应 `editor.saveAll({ force: true })`）。 */
  saveAll: () => Promise<void>;
  /** 保存后仍未落盘或出错的缓冲（用于判定是否允许关窗）。 */
  pendingWrites: () => PendingWrite[];
  /** 提交偏好防抖队列；返回失败原因（null = 成功）。 */
  flushPreferences: () => Promise<string | null>;
  /** 真正关闭窗口（Tauri `getCurrentWindow().destroy()`）。 */
  destroy: () => Promise<void>;
  /** 错误记录/可见提示。 */
  onError: (message: string) => void;
}

/** Tauri 窗口的最小接口（便于注入假窗口单测）。 */
export interface CloseFlushWindow {
  onCloseRequested(handler: (event: CloseRequestEvent) => void | Promise<void>): Promise<() => void>;
  destroy(): Promise<void>;
}

export interface CloseFlushInstallOptions {
  saveAll: () => Promise<void>;
  pendingWrites: () => PendingWrite[];
  /** 缺省动态 import('@tauri-apps/api/window') 并 getCurrentWindow()。 */
  loadWindow?: () => Promise<CloseFlushWindow>;
  /** 缺省动态 import('@core/ipc/preferences') 并 flushPreferences()。 */
  flushPreferences?: () => Promise<string | null>;
  /** 缺省记录到 lastCloseFlushError() 与 console.error。 */
  onError?: (message: string) => void;
}

/** 编辑器 store 的关窗刷盘最小接口（避免 closeFlush 反向依赖 Pinia store 类型）。 */
export interface CloseFlushEditorLike {
  saveAll(options?: { force?: boolean }): Promise<void>;
  buffers: ReadonlyArray<{
    relPath: string;
    content: string;
    savedContent: string;
    error: string | null;
  }>;
}

/**
 * 由编辑器 store 构造关窗刷盘选项（bootstrap 使用；独立导出便于用真实 editor store 单测）。
 *
 * `force: true`：内容没改过也要写盘 —— 否则「文件在外部被删除/改动后关窗」会被幂等短路，
 * 保存错误永不浮现，窗口却直接关闭（与 7.5「保存当前笔记」同一根因）。
 */
export function editorCloseFlushOptions(
  editor: CloseFlushEditorLike,
): Pick<CloseFlushInstallOptions, 'saveAll' | 'pendingWrites'> {
  return {
    saveAll: () => editor.saveAll({ force: true }),
    pendingWrites: () =>
      editor.buffers
        // force 保存后仍有 error，或内容与已落盘基线不一致 ⇒ 不允许关窗（不静默丢内容）。
        .filter((b) => b.error !== null || b.content !== b.savedContent)
        .map((b) => ({ relPath: b.relPath, error: b.error })),
  };
}

/** 最近一次关窗刷盘错误（R-15：不静默吞；深链诊断/用例可读）。 */
let lastCloseFlushError: string | null = null;

export function getLastCloseFlushError(): string | null {
  return lastCloseFlushError;
}

export function resetLastCloseFlushError(): void {
  lastCloseFlushError = null;
}

function defaultOnError(message: string): void {
  lastCloseFlushError = message;
  // CODE-07 禁 console.log；错误必须留下记录（R-15）。buffer 级错误另由编辑器内联显示。
  console.error('[close-flush]', message);
}

function pendingErrorMessage(pending: PendingWrite[]): string {
  const first = pending[0];
  const detail = first.error ?? '内容尚未写入磁盘';
  return `仍有 ${pending.length} 个标签未保存/保存失败，已取消关闭：${first.relPath}（${detail}）`;
}

/**
 * 纯逻辑关窗处理器：同步 preventDefault → await saveAll → 检查未保存 → flush 偏好 → destroy。
 *
 * 失败语义：
 * - 笔记保存失败/仍有未落盘缓冲：**保留窗口**，onError 记录；内容仍在缓冲区且 buffer.error 可见；
 * - 偏好 flush 失败：记录可见错误但**不阻止关闭**——偏好不是笔记内容，不能因全局库故障把用户困在窗口里；
 * - 保存过程抛异常：保留窗口并记录；
 * - destroy 失败：复位守卫允许用户重试；
 * - 保存进行中再次收到关闭请求：仍 preventDefault，但不重复保存/销毁（防循环与重复写盘）。
 */
export function createCloseRequestHandler(
  deps: CloseFlushDeps,
): (event: CloseRequestEvent) => Promise<void> {
  let closing = false;
  return async (event: CloseRequestEvent): Promise<void> => {
    // 必须同步调用：Tauri 在 handler 返回后若未见 preventDefault 会直接销毁窗口（await 之后再调无效）。
    event.preventDefault();
    if (closing) return;
    closing = true;
    let mayDestroy = false;
    try {
      await deps.saveAll();
      const pending = deps.pendingWrites();
      if (pending.length > 0) {
        deps.onError(pendingErrorMessage(pending));
        return;
      }
      const prefError = await deps.flushPreferences();
      if (prefError) deps.onError(`偏好设置未保存（不影响笔记内容）：${prefError}`);
      mayDestroy = true;
    } catch (err) {
      deps.onError(`关闭前保存失败，已取消关闭：${asKpError(err).message}`);
    } finally {
      if (!mayDestroy) closing = false;
    }
    if (!mayDestroy) return;
    try {
      await deps.destroy();
    } catch (err) {
      closing = false; // 允许用户再次尝试关窗
      deps.onError(`关闭窗口失败，请重试：${asKpError(err).message}`);
    }
  };
}

async function loadTauriWindow(): Promise<CloseFlushWindow> {
  // 动态 import：非 Tauri 环境（单测/纯浏览器调试）不应在模块加载期就失败。
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  return {
    onCloseRequested: (handler) => win.onCloseRequested(handler),
    destroy: () => win.destroy(),
  };
}

async function defaultFlushPreferences(): Promise<string | null> {
  try {
    // 动态 import：便于单测/部分 mock 场景下安全降级，且避免启动期强耦合偏好模块。
    const preferences = await import('@core/ipc/preferences');
    if (typeof preferences.flushPreferences !== 'function') return null;
    await preferences.flushPreferences();
    return typeof preferences.preferenceFlushError === 'function'
      ? preferences.preferenceFlushError()
      : null;
  } catch (err) {
    return asKpError(err).message;
  }
}

/** 单例守卫：已安装的注销函数 / 进行中的安装（重复调用不得重复注册 onCloseRequested）。 */
let installedDispose: (() => void) | null = null;
let installPromise: Promise<() => void> | null = null;

/**
 * 安装 Tauri 关窗钩子（bootstrap 调用一次）。
 * @returns 注销函数（测试/热更新用；正式启动不注销）。非 Tauri 环境返回 no-op。
 */
export function installCloseFlush(options: CloseFlushInstallOptions): Promise<() => void> {
  if (installedDispose) return Promise.resolve(installedDispose);
  if (installPromise) return installPromise;
  installPromise = (async () => {
    try {
      if (typeof window === 'undefined') return () => undefined;
      const loader = options.loadWindow ?? loadTauriWindow;
      const win = await loader();
      const handler = createCloseRequestHandler({
        saveAll: options.saveAll,
        pendingWrites: options.pendingWrites,
        flushPreferences: options.flushPreferences ?? defaultFlushPreferences,
        destroy: () => win.destroy(),
        onError: options.onError ?? defaultOnError,
      });
      const unlisten = await win.onCloseRequested(handler);
      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        if (installedDispose === dispose) installedDispose = null;
        try {
          unlisten();
        } catch (err) {
          console.warn('注销关窗钩子失败', asKpError(err).message);
        }
      };
      installedDispose = dispose;
      return dispose;
    } catch (err) {
      // 非 Tauri 环境安全降级：不阻断启动，不注册任何监听。
      console.warn('关窗刷盘钩子未安装（非 Tauri 环境或窗口 API 不可用）', asKpError(err).message);
      return () => undefined;
    } finally {
      installPromise = null;
    }
  })();
  return installPromise;
}
