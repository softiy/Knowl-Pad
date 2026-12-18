import { describe, expect, it } from 'vitest';
import {
  attachmentEmbed, attachmentTargetDir, attachmentType, attachmentTypeIcon, bytesToBase64, extensionOf, isPasteExtension,
  mimeImageExtension, normalizeAttachmentDir, normalizeAttachmentPolicy, relativeAttachmentPath,
} from '@features/attachments/logic';

describe('附件类型/存储策略（FR-ATTACH-01/02、D-58）', () => {
  it('按扩展名识别 image / pdf / audio / video / other，大小写不敏感', () => {
    expect(attachmentType('a.PNG')).toBe('image');
    expect(attachmentType('dir/a.jpeg')).toBe('image');
    expect(attachmentType('doc.pdf')).toBe('pdf');
    expect(attachmentType('voice.mp3')).toBe('audio');
    expect(attachmentType('v.webm')).toBe('video');
    expect(attachmentType('README')).toBe('other');
    expect(attachmentType('x.svg')).toBe('image');
    expect(attachmentTypeIcon('a.png')).toBe('🖼');
    expect(attachmentTypeIcon('a.pdf')).toBe('📕');
    expect(attachmentTypeIcon('a.mp3')).toBe('🎵');
    expect(attachmentTypeIcon('a.mp4')).toBe('🎬');
    expect(attachmentTypeIcon('a.zip')).toBe('📎');
  });
  it('三种 storage policy 的目标目录与 Vault 相对路径正确（含嵌套笔记与根）', () => {
    expect(attachmentTargetDir('sameDir', 'attachments', 'notes/a.md')).toBe('notes');
    expect(attachmentTargetDir('sameDir', 'ignored', 'a.md')).toBe('');
    expect(attachmentTargetDir('vaultRoot', '', 'notes/a.md')).toBe('attachments');
    expect(attachmentTargetDir('vaultRoot', '/assets/', 'note.md')).toBe('assets');
    expect(attachmentTargetDir('noteAssets', '', 'notes/a.md')).toBe('notes/a.assets');
    expect(attachmentTargetDir('noteAssets', '', 'a.md')).toBe('a.assets');
  });
  it('policy/dir 坏值回落安全缺省；dir 归一为斜杠并去首尾', () => {
    expect(normalizeAttachmentPolicy('weird')).toBe('sameDir');
    expect(normalizeAttachmentPolicy('noteAssets')).toBe('noteAssets');
    expect(normalizeAttachmentDir('  /a\\b/ ')).toBe('a/b');
    expect(normalizeAttachmentDir('')).toBe('attachments');
    expect(normalizeAttachmentDir(undefined)).toBe('attachments');
  });
  it('extension/base64/mime/paste 限制是实现契约的纯函数', () => {
    expect(extensionOf('dir/Pasted image 1.PNG')).toBe('png');
    expect(isPasteExtension('png')).toBe(true);
    expect(isPasteExtension('svg')).toBe(false);
    expect(mimeImageExtension('image/jpeg')).toBe('jpg');
    expect(mimeImageExtension('image/svg+xml')).toBeNull();
    const bytes = new TextEncoder().encode('hello').buffer;
    expect(bytesToBase64(bytes)).toBe('aGVsbG8=');
    expect(attachmentEmbed('diagram 1.png')).toBe('![[diagram 1.png]]');
  });
  it('relativeAttachmentPath：同目录/跨目录/向上，与 asset 解析后的 Vault 相对路径一致', async () => {
    expect(relativeAttachmentPath('notes/a.md', 'notes/a.assets/x.png')).toBe('a.assets/x.png');
    expect(relativeAttachmentPath('notes/a.md', 'assets/x.png')).toBe('../assets/x.png');
    expect(relativeAttachmentPath('a.md', 'notes/a.assets/x.png')).toBe('notes/a.assets/x.png');
    const { resolveAssetSrc } = await import('@core/markdown/assetPath');
    expect(resolveAssetSrc('C:/vault', 'notes/a.md', relativeAttachmentPath('notes/a.md', 'assets/x.png'))).toBe('C:/vault/assets/x.png');
  });
});
