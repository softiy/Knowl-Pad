//! 附件前端纯逻辑（M6 批次 4/5）：类型识别、目录策略、base64 与引用文本。

export type AttachmentPolicy = 'sameDir' | 'vaultRoot' | 'noteAssets';
export type AttachmentType = 'image' | 'pdf' | 'audio' | 'video' | 'other';

export const DEFAULT_ATTACHMENT_POLICY: AttachmentPolicy = 'sameDir';
export const DEFAULT_ATTACHMENT_DIR = 'attachments';
export const ATTACHMENT_POLICY_KEY = 'files.attachmentPolicy';
export const ATTACHMENT_DIR_KEY = 'files.attachmentDir';

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'oga', 'flac', 'aac', 'opus']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'ogv']);
const PASTE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

export function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function attachmentType(name: string): AttachmentType {
  const ext = extensionOf(name);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'other';
}

/** 文件树图标：图片/PDF/音频/视频与其他附件区分（FR-ATTACH-01/10；顺带覆盖 FR-FILE-03 子类型）。 */
export function attachmentTypeIcon(name: string): string {
  switch (attachmentType(name)) {
    case 'image': return '🖼'; case 'pdf': return '📕'; case 'audio': return '🎵'; case 'video': return '🎬'; default: return '📎';
  }
}

export function normalizeAttachmentPolicy(raw: unknown): AttachmentPolicy {
  return raw === 'vaultRoot' || raw === 'noteAssets' ? raw : DEFAULT_ATTACHMENT_POLICY;
}

/** 统一为正斜杠、去首尾斜杠；空值回退到默认 attachments。 */
export function normalizeAttachmentDir(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ATTACHMENT_DIR;
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return clean.length > 0 ? clean : DEFAULT_ATTACHMENT_DIR;
}

/** 根据 FR-ATTACH-02 的三策略算目标目录（Vault 相对路径，根=空串）。 */
export function attachmentTargetDir(policy: AttachmentPolicy, dir: string, noteRelPath: string): string {
  const cleanNote = noteRelPath.replace(/\\/g, '/');
  const slash = cleanNote.lastIndexOf('/');
  const noteDir = slash >= 0 ? cleanNote.slice(0, slash) : '';
  if (policy === 'vaultRoot') return normalizeAttachmentDir(dir);
  if (policy === 'noteAssets') {
    const base = cleanNote.slice(slash + 1);
    const stem = base.replace(/\.md$/i, '') || base;
    return noteDir.length > 0 ? `${noteDir}/${stem}.assets` : `${stem}.assets`;
  }
  return noteDir;
}

export function attachmentEmbed(name: string): string {
  return `![[${name}]]`;
}

/** 附件在 Vault 里的 relPath ⇒ 从当前笔记所在目录出发的引用目标（三策略都可被 asset 解析）。 */
export function relativeAttachmentPath(noteRelPath: string, attachmentRelPath: string): string {
  const from = noteRelPath.replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1);
  const to = attachmentRelPath.replace(/\\/g, '/').split('/').filter(Boolean);
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common]) common += 1;
  const relative = [...Array.from({ length: from.length - common }, () => '..'), ...to.slice(common)].join('/');
  return relative || (to[to.length - 1] ?? attachmentRelPath);
}

export function isPasteExtension(ext: string): boolean {
  return PASTE_EXT.has(ext.toLowerCase());
}

export function mimeImageExtension(mime: string): string | null {
  const m = mime.toLowerCase();
  if (m === 'image/png') return 'png';
  if (m === 'image/jpeg') return 'jpg';
  if (m === 'image/gif') return 'gif';
  if (m === 'image/webp') return 'webp';
  if (m === 'image/bmp') return 'bmp';
  return null;
}

/** 纯函数：ArrayBuffer → 标准 base64（分块避免大数组展开爆栈）。 */
export function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}
