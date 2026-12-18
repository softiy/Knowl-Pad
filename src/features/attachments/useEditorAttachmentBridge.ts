// 编辑器附件桥（M6）：ClipboardEvent/DataTransfer 与原生 Tauri 拖放入口统一收口；
// EditorView 只保留 ref/生命周期接线。
import { ref, type Ref } from 'vue';
import { createAttachmentInserter, listenNativeFileDrop } from './useAttachmentInsert';

export interface EditorAttachmentBridge {
  error: Ref<string | null>;
  onPaste: (event: ClipboardEvent) => void;
  onDropFiles: (event: DragEvent) => void;
  bindNativeDrop: () => void;
  dispose: () => void;
}

export function createEditorAttachmentBridge(
  getActiveNote: () => string | null,
  insertText: (text: string) => boolean,
): EditorAttachmentBridge {
  const error = ref<string | null>(null);
  let unlisten: (() => void) | null = null;
  let disposed = false;
  const inserter = createAttachmentInserter({
    getActiveNote, insertText, onError: (message) => { error.value = message; },
  });

  function clipboardImage(event: ClipboardEvent): File | null {
    for (const item of Array.from(event.clipboardData?.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file !== null) return file;
      }
    }
    return null;
  }
  function onPaste(event: ClipboardEvent): void {
    const file = clipboardImage(event);
    if (file === null) return;
    event.preventDefault();
    void inserter.insertClipboardImage(file);
  }
  /** 浏览器式 drop 的兜底；有 File.path 才导入原文件名，无路径的图片走无文件名粘贴。 */
  function onDropFiles(event: DragEvent): void {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const paths = files
      .map((file) => (file as File & { path?: string }).path)
      .filter((path): path is string => typeof path === 'string' && path.length > 0);
    if (paths.length > 0) { event.preventDefault(); void inserter.insertPaths(paths); return; }
    const first = files[0];
    if (files.length === 1 && first && first.type.startsWith('image/')) {
      event.preventDefault(); void inserter.insertClipboardImage(first);
    }
  }
  /** Tauri 原生拖放是桌面壳拿到外部文件绝对路径的通道；jsdom 下 listenNativeFileDrop 自行降级。 */
  function bindNativeDrop(): void {
    void listenNativeFileDrop((paths) => { void inserter.insertPaths(paths); }).then((off) => {
      if (disposed) off(); else unlisten = off;
    });
  }
  function dispose(): void {
    disposed = true;
    unlisten?.(); unlisten = null;
  }
  return { error, onPaste, onDropFiles, bindNativeDrop, dispose };
}
