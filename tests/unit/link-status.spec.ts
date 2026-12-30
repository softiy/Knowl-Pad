import { describe, expect, it } from 'vitest';
import {
  applyLinkStatus,
  anchorMissingOf,
  buildLinkStatusIndex,
  dstRelPathOf,
  loadLinkStatus,
  normalizeTarget,
  stateClass,
  stateOfTarget,
} from '@core/markdown/linkStatus';
import type { OutgoingLink } from '@core/ipc/linkCommands';

function link(over: Partial<OutgoingLink> & { targetRef: string; status: string }): OutgoingLink {
  return { linkKind: 'wikilink', line: 1, col: 1, dstRelPath: null, anchorMissing: false, ...over };
}

describe('链接状态索引（FR-EDITOR-27 的判据）', () => {
  it('已裁决 → resolved；无候选 → dangling；多候选 → ambiguous', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'notes/a.md' }),
      link({ targetRef: 'b', status: 'dangling' }),
      link({ targetRef: 'c', status: 'ambiguous' }),
    ]);
    expect(stateOfTarget(index, 'a')).toBe('resolved');
    expect(stateOfTarget(index, 'b')).toBe('dangling');
    expect(stateOfTarget(index, 'c')).toBe('ambiguous');
  });

  it('"resolved 但没有 dstRelPath"按悬空处理（不指向任何文件就不是可跳转的链接）', () => {
    const index = buildLinkStatusIndex([link({ targetRef: 'a', status: 'resolved', dstRelPath: null })]);
    expect(stateOfTarget(index, 'a')).toBe('dangling');
  });

  it('目标比较折叠大小写、分隔符与 .md 后缀；不在清单里 ⇒ null（中性，不冒充悬空）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'Notes/A.md', status: 'resolved', dstRelPath: 'notes/a.md' }),
    ]);
    expect(normalizeTarget(' notes\\a.MD ')).toBe('notes/a');
    expect(stateOfTarget(index, 'notes/a')).toBe('resolved');
    expect(stateOfTarget(index, 'notes/a.md')).toBe('resolved');
    expect(stateOfTarget(index, '别的笔记')).toBeNull();
  });

  it('同一目标多条时取**最不确定**的那个（宁可提示不确定，也不猜一个目标跳过去）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'x/a.md' }),
      link({ targetRef: 'A', status: 'ambiguous' }),
    ]);
    expect(stateOfTarget(index, 'a')).toBe('ambiguous');
  });

  it('状态 → 类名：resolved 没有额外类，其余各有一个', () => {
    expect(stateClass('resolved')).toBe('');
    expect(stateClass(null)).toBe('');
    expect(stateClass('dangling')).toBe('kp-link--dangling');
    expect(stateClass('ambiguous')).toBe('kp-link--ambiguous');
  });

  it('applyLinkStatus 把状态打到达 DOM 上，并且**能退掉**旧状态', () => {
    const doc = new DOMParser().parseFromString(
      '<div><span data-kp-link="a"></span><span data-kp-link="b" class="kp-link--dangling"></span></div>',
      'text/html',
    );
    const root = doc.body;
    applyLinkStatus(root, buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'dangling' }),
      link({ targetRef: 'b', status: 'resolved', dstRelPath: 'b.md' }),
    ]));
    const spans = Array.from(root.querySelectorAll('[data-kp-link]'));
    expect(spans[0]?.classList.contains('kp-link--dangling')).toBe(true);
    // b 已被裁决 ⇒ 旧的悬空类必须退掉（否则"刚创建的笔记"会永远显示成悬空）
    expect(spans[1]?.classList.contains('kp-link--dangling')).toBe(false);
  });

  it('查询失败时返回空索引而不是抛（阅读不该因索引失败整页空白）', async () => {
    // 单测环境里 `__TAURI_INTERNALS__.invoke` 直接 reject（见 tests/unit/setup.ts）
    const index = await loadLinkStatus('a.md');
    expect(stateOfTarget(index, 'a')).toBeNull();
  });
});
/**
 * 点击跳转需要的是**真实 relPath**（M5 真机 D2 / 10.7）。
 *
 * 正文里的目标是显示口径（`[[B]]` / `[[B|别名]]` 的 data-kp-link 都是 `B`），
 * 而 `note_read` 只认识 relPath —— 索引里不带 `dstRelPath`，点击就必然报「文件不存在」。
 */
describe('链接裁决索引：携带真实目标路径（D2 / 10.7）', () => {
  it('resolved 链接的 dstRelPath 可查，且容忍大小写 / 分隔符 / .md 后缀', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'Notes/B', status: 'resolved', dstRelPath: 'notes/中文 B.md' }),
    ]);
    expect(dstRelPathOf(index, 'notes/b')).toBe('notes/中文 B.md');
    expect(dstRelPathOf(index, 'notes\\B.MD')).toBe('notes/中文 B.md');
    // 状态本身不受影响
    expect(stateOfTarget(index, 'notes/b')).toBe('resolved');
  });

  it('悬空 / 歧义 / 未知目标都没有 dstRelPath（不猜路径，避免跳错或跳不存在）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: '悬空', status: 'dangling' }),
      link({ targetRef: '歧义', status: 'ambiguous', dstRelPath: 'a.md' }),
    ]);
    expect(dstRelPathOf(index, '悬空')).toBeNull();
    expect(dstRelPathOf(index, '歧义')).toBeNull();
    expect(dstRelPathOf(index, '不在清单里')).toBeNull();
  });

  it('同目标多条时，最终状态不确定则丢掉路径（宁可不可跳，也不跳错）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'x/a.md' }),
      link({ targetRef: 'A', status: 'ambiguous' }),
    ]);
    expect(dstRelPathOf(index, 'a')).toBeNull();
  });

  it('同目标多条 resolved（都带路径）：保留其中一条可跳路径', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'dir/a.md' }),
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'dir/a.md' }),
    ]);
    expect(dstRelPathOf(index, 'a')).toBe('dir/a.md');
  });

  it('同目标里有一条 resolved 但没路径 ⇒ 按悬空合并，整条不可跳（保守口径）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'resolved', dstRelPath: null }),
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'dir/a.md' }),
    ]);
    expect(stateOfTarget(index, 'a')).toBe('dangling');
    expect(dstRelPathOf(index, 'a')).toBeNull();
  });

  it('歧义/悬空在前、resolved 在后：仍保持"不可跳"，不产生带路径的不可跳状态', () => {
    // 顺序敏感：合并逻辑曾经在"后一条 resolved 带路径"时给 ambiguous 状态补上 dstRelPath，
    // 点击就会绕过"歧义不猜目标"的裁决 —— 这里两个顺序都钉住。
    const ambiguousFirst = buildLinkStatusIndex([
      link({ targetRef: 'a', status: 'ambiguous' }),
      link({ targetRef: 'a', status: 'resolved', dstRelPath: 'x/a.md' }),
    ]);
    expect(stateOfTarget(ambiguousFirst, 'a')).toBe('ambiguous');
    expect(dstRelPathOf(ambiguousFirst, 'a')).toBeNull();

    const danglingFirst = buildLinkStatusIndex([
      link({ targetRef: 'b', status: 'dangling' }),
      link({ targetRef: 'b', status: 'resolved', dstRelPath: 'x/b.md' }),
    ]);
    expect(stateOfTarget(danglingFirst, 'b')).toBe('dangling');
    expect(dstRelPathOf(danglingFirst, 'b')).toBeNull();
  });

  it('resolved 但后端没给 dstRelPath ⇒ 按悬空处理且没有可跳路径（既有口径）', () => {
    const index = buildLinkStatusIndex([link({ targetRef: 'a', status: 'resolved', dstRelPath: null })]);
    expect(stateOfTarget(index, 'a')).toBe('dangling');
    expect(dstRelPathOf(index, 'a')).toBeNull();
  });
});

/**
 * AC-LINK-05 / FR-LINK-03/04：锚点失效检测。
 * 链接本身仍 `resolved`（可跳到目标顶部），只是多一个 `anchorMissing` 标记与视觉类；
 * 索引按 target+anchor 区分（同目标不同锚点可不同），无 anchor 的旧调用保持兼容。
 */
describe('链接状态索引：锚点失效（AC-LINK-05 / FR-LINK-03/04）', () => {
  it('同 target 不同锚点各自独立：缺失锚点保留 resolved + anchorMissing，且仍可跳转', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'B', anchor: '存在', status: 'resolved', dstRelPath: 'B.md' }),
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true }),
    ]);
    expect(stateOfTarget(index, 'B', '存在')).toBe('resolved');
    expect(anchorMissingOf(index, 'B', '存在')).toBe(false);
    expect(stateOfTarget(index, 'B', '已删除')).toBe('resolved');
    expect(anchorMissingOf(index, 'B', '已删除')).toBe(true);
    // 锚点失效仍可跳：dstRelPath 照常给出（上层 reveal(target, 1) 落顶部）
    expect(dstRelPathOf(index, 'B', '已删除')).toBe('B.md');
    // 索引里有该目标的锚点数据，但此锚点不在清单里 ⇒ 中性（不拿别的锚点/裸目标顶替）
    expect(stateOfTarget(index, 'B', '不存在')).toBeNull();
    expect(anchorMissingOf(index, 'B', '不存在')).toBe(false);
    // 无 anchor 的调用保持兼容（旧口径按目标聚合；任一处缺失即保守提示）
    expect(stateOfTarget(index, 'B')).toBe('resolved');
    expect(anchorMissingOf(index, 'B')).toBe(true);
    expect(dstRelPathOf(index, 'B')).toBe('B.md');
  });

  it('无锚点链接不继承同目标锚点链接的失效标记（无 anchor 查询优先取无锚点条目）', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true }),
      link({ targetRef: 'B', status: 'resolved', dstRelPath: 'B.md' }),
    ]);
    expect(stateOfTarget(index, 'B')).toBe('resolved');
    expect(anchorMissingOf(index, 'B')).toBe(false);
    expect(stateOfTarget(index, 'B', '已删除')).toBe('resolved');
    expect(anchorMissingOf(index, 'B', '已删除')).toBe(true);
  });

  it('悬空/歧义不标锚点失效（仅 resolved 才校验锚点）；旧数据无锚点时按目标兼容回退', () => {
    const index = buildLinkStatusIndex([
      link({ targetRef: 'd', status: 'dangling', anchor: '标题', anchorMissing: true }),
      link({ targetRef: 'a', status: 'ambiguous', anchor: '标题', anchorMissing: true }),
      link({ targetRef: 'old', status: 'resolved', dstRelPath: 'old.md' }),
    ]);
    expect(anchorMissingOf(index, 'd', '标题')).toBe(false);
    expect(anchorMissingOf(index, 'a', '标题')).toBe(false);
    // 旧夹具/旧后端没有 anchor 字段：带 anchor 的 DOM 查询回退到按 target 的条目（不误判悬空）
    expect(stateOfTarget(index, 'old', '某个标题')).toBe('resolved');
    expect(dstRelPathOf(index, 'old', '某个标题')).toBe('old.md');
    expect(anchorMissingOf(index, 'old', '某个标题')).toBe(false);
  });

  it('applyLinkStatus 读 data-kp-anchor：同目标不同锚点分别打标，并且能退掉旧的 anchor-missing 类', () => {
    const doc = new DOMParser().parseFromString(
      '<div>' +
        '<span data-kp-link="B" data-kp-anchor="已删除"></span>' +
        '<span data-kp-link="B" data-kp-anchor="存在"></span>' +
        '<span data-kp-link="B"></span>' +
        '<span data-kp-link="B" data-kp-anchor="已删除" class="kp-link--dangling kp-link--anchor-missing"></span>' +
      '</div>',
      'text/html',
    );
    const root = doc.body;
    const index = buildLinkStatusIndex([
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md', anchorMissing: true }),
      link({ targetRef: 'B', anchor: '存在', status: 'resolved', dstRelPath: 'B.md' }),
      link({ targetRef: 'B', status: 'resolved', dstRelPath: 'B.md' }),
    ]);
    applyLinkStatus(root, index);
    const spans = Array.from(root.querySelectorAll('[data-kp-link]'));
    expect(spans[0]?.classList.contains('kp-link--anchor-missing')).toBe(true);
    expect(spans[0]?.classList.contains('kp-link--dangling')).toBe(false);
    expect(spans[1]?.classList.contains('kp-link--anchor-missing')).toBe(false);
    // 无锚点 DOM（有对应的无锚点出链）不继承同目标锚点缺失
    expect(spans[2]?.classList.contains('kp-link--anchor-missing')).toBe(false);
    // 旧类必须退掉（索引刷新后不能残留）
    expect(spans[3]?.classList.contains('kp-link--dangling')).toBe(false);
    expect(spans[3]?.classList.contains('kp-link--anchor-missing')).toBe(true);

    // 标题恢复/锚点修好后，anchor-missing 也必须能退掉
    const repaired = buildLinkStatusIndex([
      link({ targetRef: 'B', anchor: '已删除', status: 'resolved', dstRelPath: 'B.md' }),
    ]);
    applyLinkStatus(root, repaired);
    for (const span of spans) {
      expect(span.classList.contains('kp-link--anchor-missing')).toBe(false);
    }
  });
});
describe('链接状态索引：旧调用方兼容', () => {
  it('手工构造的 { byTarget } 索引（无新字段）仍可按目标查询与带锚点回退', () => {
    const legacy = {
      byTarget: new Map([
        ['b', { state: 'resolved' as const, dstRelPath: 'b.md', anchorMissing: false }],
      ]),
    };
    expect(stateOfTarget(legacy, 'b')).toBe('resolved');
    expect(dstRelPathOf(legacy, 'b')).toBe('b.md');
    // 无锚点数据时，带 data-kp-anchor 的查询回退到按 target 的条目（不误判悬空）
    expect(stateOfTarget(legacy, 'b', '某锚点')).toBe('resolved');
    expect(dstRelPathOf(legacy, 'b', '某锚点')).toBe('b.md');
    expect(anchorMissingOf(legacy, 'b', '某锚点')).toBe(false);
  });
});