// 附件插入编排（M6 批次 4/5）：编辑器 → 目标目录策略 → IPC → 光标处插 `![[name]]`。
import { attachmentImport, attachmentPasteImage, type ImportResult } from '@core/ipc/attachCommands';
import { asKpError } from '@core/ipc/errors';
import {
  attachmentEmbed, attachmentTargetDir, bytesToBase64, extensionOf, isPasteExtension, mimeImageExtension,
  relativeAttachmentPath,
} from './logic';
import { loadAttachmentSettings } from './settings';

export interface AttachmentInsertPorts {
  getActiveNote(): string | null;
  insertText(text: string): boolean;
  /** null 表示清空旧错误。 */
  onError(message: string | null): void;
}

export function createAttachmentInserter(ports: AttachmentInsertPorts) {
  function fail(err: unknown): false {
    ports.onError(asKpError(err).message);
    return false;
  }

  function insertResult(result: ImportResult, noteRelPath: string): boolean {
    const target = relativeAttachmentPath(noteRelPath, result.relPath);
    if (!ports.insertText(attachmentEmbed(target))) {
      ports.onError(`无法在光标处插入附件引用：${attachmentEmbed(target)}`);
      return false;
    }
    return true;
  }

  /** 拖入路径（Tauri 原生拖放事件给的是绝对路径）— 逐个导入并插入；一个失败即停。 */
  async function insertPaths(paths: string[]): Promise<boolean> {
    ports.onError(null);
    const note = ports.getActiveNote();
    if (note === null) { ports.onError('请先打开一篇笔记，再拖入附件'); return false; }
    try {
      const settings = await loadAttachmentSettings();
      const dir = attachmentTargetDir(settings.policy, settings.dir, note);
      for (const path of paths) {
        const result = await attachmentImport(path, dir, 'renameNew');
        if (!insertResult(result, note)) return false;
      }
      return true;
    } catch (err) { return fail(err); }
  }

  /** 粘贴剪贴板图片：改用固定命名规则（Pasted image <时间戳>.<ext>）。 */
  async function insertClipboardImage(file: File): Promise<boolean> {
    ports.onError(null);
    const note = ports.getActiveNote();
    if (note === null) { ports.onError('请先打开一篇笔记，再粘贴图片'); return false; }
    const ext = (mimeImageExtension(file.type) ?? extensionOf(file.name)).toLowerCase();
    if (!isPasteExtension(ext)) { ports.onError('仅支持粘贴 png/jpg/jpeg/gif/webp/bmp 图片'); return false; }
    try {
      const settings = await loadAttachmentSettings();
      const dir = attachmentTargetDir(settings.policy, settings.dir, note);
      const bytes = await file.arrayBuffer();
      const result = await attachmentPasteImage(bytesToBase64(bytes), ext, dir);
      return insertResult(result, note);
    } catch (err) { return fail(err); }
  }

  return { insertPaths, insertClipboardImage };
}

/** 监听 Tauri 原生文件拖放（Webview 级）；非 Tauri/jsdom 环境返回空清理函数。 */
export async function listenNativeFileDrop(onPaths: (paths: string[]) => void): Promise<() => void> {
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview');
    return await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === 'drop' && event.payload.paths.length > 0) onPaths(event.payload.paths);
    });
  } catch (err) {
    // jsdom/浏览器预览没有 Tauri 的 webview 元数据；这是可预期的降级（原生拖放只在桌面壳生效）。
    if (import.meta.env.MODE !== 'test') {
      console.debug('原生文件拖放监听不可用（非桌面运行时）', err instanceof Error ? err.message : String(err));
    }
    return () => {};
  }
}
