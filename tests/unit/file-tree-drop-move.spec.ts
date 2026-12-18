import { describe, expect, it } from 'vitest';
import { planDropMove } from '@features/file-tree/stores/fileOpsDropMove';

describe('FR-FILE-26：拖放路径规划', () => {
  it('文件/文件夹落到目标文件夹都拼上最后一段名；落到空白（toDir=""）回根', () => {
    expect(planDropMove('docs/a.md', 'archive').dialog?.value).toBe('archive/a.md');
    expect(planDropMove('docs/sub', '').dialog?.value).toBe('sub');
  });
  it('不允许把文件夹拖进自身或后代；拖回当前目录不计为移动', () => {
    expect(planDropMove('docs', 'docs')).toMatchObject({ error: true });
    expect(planDropMove('docs', 'docs/sub')).toMatchObject({ error: true });
    expect(planDropMove('docs/a.md', 'docs').dialog).toBeUndefined();
    expect(planDropMove('docs/a.md', 'docs').notice).toBe('已在当前目录');
  });
});
