/** 设置 JSON 的浏览器侧 I/O（FR-SET-08）：下载（Blob URL）与读取本地文件，均不新增 Tauri 权限。 */

/** 导出文件名（本地时间戳）。 */
export function settingsExportFileName(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `knowl-pad-settings-${stamp}.json`;
}

/**
 * 触发浏览器下载（Blob URL + 临时 <a download>）；无需新增 Tauri 权限。
 * 环境不支持或抛错时返回 false，由界面展示 JSON 文本供手动复制（不静默失败，R-15）。
 */
export function triggerJsonDownload(filename: string, text: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  let url: string | null = null;
  try {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } catch (err) {
    console.warn('设置导出下载失败，改为展示 JSON 文本', err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    if (url !== null && typeof URL.revokeObjectURL === 'function') {
      const target = url;
      setTimeout(() => { URL.revokeObjectURL(target); }, 0);
    }
  }
}

/** 读取用户选择的 JSON 文件（优先 File.text，旧 WebView 回退 FileReader）。 */
export async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { resolve(typeof reader.result === 'string' ? reader.result : ''); };
    reader.onerror = () => { reject(reader.error ?? new Error('读取设置文件失败')); };
    reader.readAsText(file);
  });
}
