import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ imp: vi.fn(), paste: vi.fn(), load: vi.fn() }));
vi.mock('@core/ipc/attachCommands', () => ({ attachmentImport: hoisted.imp, attachmentPasteImage: hoisted.paste }));
vi.mock('@features/attachments/settings', () => ({ loadAttachmentSettings: hoisted.load }));

import { createAttachmentInserter } from '@features/attachments/useAttachmentInsert';

const result = (name: string) => ({ relPath: `notes/${name}`, name, sizeBytes: 1, mtimeMs: 1, renamed: false });
function ports(over: { active?: string | null; insert?: boolean } = {}) {
  const inserted: string[] = [];
  const onError = vi.fn();
  return { inserted, onError, ports: {
    getActiveNote: () => ('active' in over ? (over.active ?? null) : 'notes/a.md'),
    insertText: (text: string) => { inserted.push(text); return over.insert ?? true; },
    onError,
  } };
}

describe('createAttachmentInserter（M6 附件插入）', () => {
  beforeEach(() => { hoisted.imp.mockReset(); hoisted.paste.mockReset(); hoisted.load.mockReset(); hoisted.load.mockResolvedValue({ policy: 'sameDir', dir: 'attachments' }); });

  it('insertPaths：按当前笔记策略算目录 → attachmentImport(renameNew) → 光标处插 ![[最终名]]', async () => {
    hoisted.imp.mockResolvedValueOnce(result('diagram 1.png')).mockResolvedValueOnce(result('b.pdf'));
    const { ports: p, inserted, onError } = ports();
    const ok = await createAttachmentInserter(p).insertPaths(['C:/in/diagram.png', 'C:/in/b.pdf']);
    expect(ok).toBe(true);
    expect(hoisted.imp).toHaveBeenNthCalledWith(1, 'C:/in/diagram.png', 'notes', 'renameNew');
    expect(inserted).toEqual(['![[diagram 1.png]]', '![[b.pdf]]']);
    expect(onError).toHaveBeenCalledWith(null);
  });

  it('vaultRoot 策略把可配置目录传下去；嵌套笔记的引用按当前笔记目录相对寻址；无打开笔记直接报错且不调用 IPC', async () => {
    hoisted.load.mockResolvedValue({ policy: 'vaultRoot', dir: 'assets' });
    hoisted.imp.mockResolvedValue({ ...result('x.png'), relPath: 'assets/x.png' });
    const { ports: p, inserted } = ports();
    await createAttachmentInserter(p).insertPaths(['C:/x.png']);
    expect(hoisted.imp).toHaveBeenCalledWith('C:/x.png', 'assets', 'renameNew');
    expect(inserted).toEqual(['![[../assets/x.png]]']);
    const none = ports({ active: null });
    expect(await createAttachmentInserter(none.ports).insertPaths(['C:/x.png'])).toBe(false);
    expect(hoisted.imp).toHaveBeenCalledTimes(1);
    expect(none.ports.onError).toHaveBeenCalledWith('请先打开一篇笔记，再拖入附件');
  });

  it('导入失败或光标插入失败都不抛：给用户可见错误，不假称插入成功', async () => {
    hoisted.imp.mockRejectedValueOnce(new Error('磁盘已满'));
    const a = ports();
    expect(await createAttachmentInserter(a.ports).insertPaths(['C:/x.png'])).toBe(false);
    expect(a.ports.onError).toHaveBeenLastCalledWith('磁盘已满');
    expect(a.inserted).toEqual([]);
    hoisted.imp.mockResolvedValueOnce(result('x.png'));
    const b = ports({ insert: false });
    expect(await createAttachmentInserter(b.ports).insertPaths(['C:/x.png'])).toBe(false);
    expect(b.ports.onError.mock.calls.at(-1)?.[0]).toContain('无法在光标处插入');
  });

  it('insertClipboardImage：按 MIME 规范扩展名并把 base64 交给 attachmentPasteImage', async () => {
    hoisted.load.mockResolvedValue({ policy: 'noteAssets', dir: 'attachments' });
    hoisted.paste.mockResolvedValue({ ...result('Pasted image 1.png'), relPath: 'notes/a.assets/Pasted image 1.png' });
    const p = ports();
    const file = { name: 'clip.png', type: 'image/png', arrayBuffer: async () => new TextEncoder().encode('hello').buffer } as File;
    expect(await createAttachmentInserter(p.ports).insertClipboardImage(file)).toBe(true);
    expect(hoisted.paste).toHaveBeenCalledWith('aGVsbG8=', 'png', 'notes/a.assets');
    expect(p.inserted).toEqual(['![[a.assets/Pasted image 1.png]]']);
    const svg = { name: 'x.svg', type: 'image/svg+xml', arrayBuffer: async () => new ArrayBuffer(0) } as File;
    expect(await createAttachmentInserter(p.ports).insertClipboardImage(svg)).toBe(false);
    expect(hoisted.paste).toHaveBeenCalledTimes(1);
  });
});
