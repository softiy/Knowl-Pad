/**
 * 阅读态链接的**状态解析**（FR-EDITOR-27：悬空链接在视觉上与正常链接区分；
 * FR-LINK-03/04 / AC-LINK-05：锚点失效的链接仍 resolved，但要有视觉警示）。
 *
 * 为什么不在渲染器里判断：渲染器是**纯函数 + LRU 缓存**，把索引查询塞进去会让缓存键得带上
 * "当前索引状态"（索引一变整片缓存失效）。这里改成**渲染后打标**：
 * 一次 `link_outgoing`（该笔记的全部出链 + 已有裁决结果）→ 把状态映射成 CSS 类打到已渲染的 DOM 上。
 *
 * 状态来自索引阶段的链接裁决（MD-WL-03），本模块**不重新实现裁决**：
 * - `resolved`：目标已裁决到某个 `.md` ⇒ 可跳转；
 * - `dangling`：无候选 ⇒ 视觉区分 + 点击创建（FR-EDITOR-27）；
 * - `ambiguous`：多个候选 ⇒ 视觉上也按"未确定"处理（不猜目标，避免跳错笔记）；
 * - **未知**（不在出链清单里）：保持中性样式 —— 索引还没跑完时不能把全部链接画成悬空。
 *
 * **锚点维度（AC-LINK-05）**：同一目标不同锚点的状态可以不同（`[[B#存在]]` 与 `[[B#已删]]`），
 * 因此索引按 `target + anchor` 建键；`anchor_missing` 只作为 resolved 上的附加标记，
 * 不改状态（仍可跳到目标顶部）。无 anchor 的旧调用（状态查询 / 没有 data-kp-anchor 的 DOM）
 * 仍按目标聚合，保持既有行为。
 *
 * **点击跳转需要真实 relPath**（M5 真机 D2 / 10.7）：正文里的目标是**显示口径**
 * （`[[B]]` / `[[B|别名]]` 的 data-kp-link 都是 `B`），而 `note_read` 只认识
 * vault 相对路径。把 `dstRelPath` 一起带在索引里，点击时替换成它即可 —— 显示文本不变。
 */
import { linkOutgoing, type OutgoingLink } from '@core/ipc/linkCommands';

/** 链接状态（在 DOM 上体现为 `kp-link--<state>`）。 */
export type KpLinkState = 'resolved' | 'dangling' | 'ambiguous';

/** 一个目标（+锚点）在索引里的完整裁决结果。 */
export interface LinkTargetStatus {
  state: KpLinkState;
  /**
   * `resolved` 时指向的**真实** relPath（点击跳转用它）；其余状态恒 `null`。
   *
   * 语义上它和 `state` 是绑定的：没有目标路径的"已裁决"就是不可跳转的（见 {@link stateOf}），
   * 因此这里不会出现 `state === 'dangling' && dstRelPath !== null` 的组合。
   */
  dstRelPath: string | null;
  /**
   * FR-LINK-03/04 / AC-LINK-05：`resolved` 但标题 / 块 ID 锚点已不存在。
   * 不影响状态与跳转（跳目标顶部），仅用于视觉警示。
   */
  anchorMissing: boolean;
}

/** 链接裁决索引（键已规范化，见 {@link normalizeTarget} 与 {@link statusKey}）。 */
export interface LinkStatusIndex {
  /** 键 = `目标`（无锚点）或 `目标\u0000锚点`：同目标不同锚点各自独立。 */
  byTarget: Map<string, LinkTargetStatus>;
  /** 仅按目标聚合（旧口径）：没有锚点参数的状态查询 / 索引里完全没有锚点数据时使用。 */
  byBareTarget?: Map<string, LinkTargetStatus>;
  /** 出现过锚点的目标集合：用于区分"旧数据没有锚点"与"这个锚点不在索引里"。 */
  anchoredTargets?: Set<string>;
}

/** 空索引（加载失败时的安全降级；也避免调用方各自拼 Map/Set）。 */
export function emptyLinkStatusIndex(): LinkStatusIndex {
  return { byTarget: new Map(), byBareTarget: new Map(), anchoredTargets: new Set() };
}

/**
 * 目标规范化（**只用于比较**，不回写显示）：
 * 大小写不敏感、去 `.md` 后缀、统一分隔符、去掉前后空白。
 *
 * 为什么连大小写也折叠：Wikilink 的目标匹配本身就是"大小写不敏感"（与标签的 `norm` 同理），
 * 这一步只是把两侧拉到同一口径，**不会**改变渲染出来的字形。
 */
export function normalizeTarget(raw: string): string {
  return raw.trim().replace(/\\/g, '/').toLowerCase().replace(/\.md$/, '');
}

/** 锚点规范化：只去首尾空白；标题与块 ID 的大小写/字符本身有语义，不折叠。 */
export function normalizeAnchor(raw: string | null | undefined): string {
  return (raw ?? '').trim();
}

/** 索引键：无锚点 = 目标；有锚点 = `目标\u0000锚点`（`\u0000` 不会出现在目标/锚点里）。 */
function statusKey(base: string, anchor: string): string {
  return anchor ? `${base}\u0000${anchor}` : base;
}

/** 一个出链对某个链接目标的"贡献"（多条同目标时取**最不确定**的那个，见 {@link buildLinkStatusIndex}）。 */
function stateOf(link: OutgoingLink): KpLinkState {
  if (link.status === 'resolved' && link.dstRelPath) return 'resolved';
  if (link.status === 'ambiguous') return 'ambiguous';
  return 'dangling';
}

/** 同一目标出现多条时的合并口径：歧义 > 悬空 > 已裁决（宁可提示"不确定"，也不猜一个目标跳过去）。 */
const SEVERITY: Record<KpLinkState, number> = { ambiguous: 0, dangling: 1, resolved: 2 };

/** 合并两条同键结果：状态取更不确定的；同为 resolved 时锚点缺失取 OR（保守提示）。 */
function mergeStatus(prev: LinkTargetStatus | undefined, next: LinkTargetStatus): LinkTargetStatus {
  if (prev === undefined) return next;
  if (SEVERITY[next.state] < SEVERITY[prev.state]) return next;
  if (SEVERITY[next.state] > SEVERITY[prev.state]) return prev;
  return { ...prev, anchorMissing: prev.anchorMissing || next.anchorMissing };
}

/**
 * 由出链清单构建状态索引。
 *
 * `link_outgoing` 的 `targetRef` 与正文里写的目标**通常是同一个串**（裁决器用它去匹配文件名），
 * 但为了容忍 `.md` 后缀与大小写差异，这里按 {@link normalizeTarget} 折叠后建索引。
 *
 * 合并时 `dstRelPath` 只在最终状态是 `resolved` 时保留 —— 同目标出现歧义/悬空时宁可"不可跳"，
 * 也不拿其中一条的路径去跳（那正是 FR-EDITOR-27 要避免的"跳错笔记"）。
 */
export function buildLinkStatusIndex(links: OutgoingLink[]): LinkStatusIndex {
  const byTarget = new Map<string, LinkTargetStatus>();
  const byBareTarget = new Map<string, LinkTargetStatus>();
  const anchoredTargets = new Set<string>();
  for (const link of links) {
    const base = normalizeTarget(link.targetRef);
    if (!base) continue;
    const state = stateOf(link);
    const anchor = normalizeAnchor(link.anchor);
    if (anchor) anchoredTargets.add(base);
    const status: LinkTargetStatus = {
      state,
      dstRelPath: state === 'resolved' ? (link.dstRelPath ?? null) : null,
      // 仅 resolved 且后端明确标记才算；悬空/歧义不挂锚点失效（FR-LINK-03）。
      anchorMissing: state === 'resolved' && link.anchorMissing === true,
    };
    const key = statusKey(base, anchor);
    byTarget.set(key, mergeStatus(byTarget.get(key), status));
    byBareTarget.set(base, mergeStatus(byBareTarget.get(base), status));
  }
  return { byTarget, byBareTarget, anchoredTargets };
}

/** 按 `target`（+可选 `anchor`）查完整裁决结果；清单里没有 ⇒ null（中性样式，见文件头）。 */
export function targetStatus(
  index: LinkStatusIndex,
  target: string,
  anchor?: string | null,
): LinkTargetStatus | null {
  const base = normalizeTarget(target);
  if (!base) return null;
  const normalizedAnchor = normalizeAnchor(anchor);
  if (normalizedAnchor) {
    const exact = index.byTarget.get(statusKey(base, normalizedAnchor));
    if (exact) return exact;
    // 旧后端/旧夹具没有锚点数据时回退到只按 target 的条目；有锚点数据但不含此锚点 ⇒ 中性。
    const hasAnchorData = index.anchoredTargets?.has(base) ?? false;
    return hasAnchorData ? null : (index.byTarget.get(base) ?? null);
  }
  return index.byTarget.get(base) ?? index.byBareTarget?.get(base) ?? null;
}

/** 查一个链接目标的状态；清单里没有 ⇒ null（中性样式，见文件头）。 */
export function stateOfTarget(
  index: LinkStatusIndex,
  target: string,
  anchor?: string | null,
): KpLinkState | null {
  return targetStatus(index, target, anchor)?.state ?? null;
}

/** 查一个链接目标（+锚点）是否锚点失效；resolved 且后端标记时为 true，其余一律 false。 */
export function anchorMissingOf(
  index: LinkStatusIndex,
  target: string,
  anchor?: string | null,
): boolean {
  return targetStatus(index, target, anchor)?.anchorMissing ?? false;
}

/**
 * 查一个链接目标的**真实 relPath**（D2/10.7 的跳转目标）；未裁决/歧义/悬空/未知 ⇒ null。
 *
 * 调用方（阅读态点击）必须用 `null` 判断"能不能跳"，而不是拿显示目标兜底 ——
 * 把显示名当路径交给 `note_read` 会报「文件不存在」，正是真机缺陷 D2 的成因。
 * 锚点失效的链接仍是 resolved，这里照常返回真实路径（点击落目标顶部，AC-LINK-05）。
 */
export function dstRelPathOf(
  index: LinkStatusIndex,
  target: string,
  anchor?: string | null,
): string | null {
  return targetStatus(index, target, anchor)?.dstRelPath ?? null;
}

/** 由索引库取该笔记的出链并建索引；失败时返回空索引（**不抛** —— 阅读不该因索引失败而空白）。 */
export async function loadLinkStatus(relPath: string): Promise<LinkStatusIndex> {
  try {
    return buildLinkStatusIndex(await linkOutgoing(relPath));
  } catch {
    // 阅读不该因索引失败整页空白；但也不能静默：保留原因到控制台便于排查（R-15 的降级口径）。
    console.warn('加载链接状态失败，阅读态先按中性样式显示');
    return emptyLinkStatusIndex();
  }
}

/** 状态 → CSS 类（`resolved` 不需要额外类：默认样式即"正常链接"）。 */
export function stateClass(state: KpLinkState | null): string {
  return state === null || state === 'resolved' ? '' : `kp-link--${state}`;
}

/** 三种互斥的状态类 + 锚点失效类（每次整片重打前全部清掉）。 */
const LINK_CLASSES = ['kp-link--dangling', 'kp-link--ambiguous', 'kp-link--anchor-missing'] as const;

/**
 * 把状态打到**已渲染**的 DOM 上（只改类名，不改结构）。
 *
 * 每次整片重打（先清掉全部状态类）—— 索引刷新后旧状态必须能**退掉**，
 * 否则一个刚被创建的笔记会永远显示成悬空。
 * 锚点从 `data-kp-anchor`（渲染器已输出）读取，与 `data-kp-link` 一起定位 `target+anchor`。
 */
export function applyLinkStatus(root: ParentNode, index: LinkStatusIndex): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-kp-link]'))) {
    const target = el.getAttribute('data-kp-link') ?? '';
    const anchor = el.getAttribute('data-kp-anchor');
    const status = targetStatus(index, target, anchor);
    el.classList.remove(...LINK_CLASSES);
    if (!status) continue;
    const cls = stateClass(status.state);
    if (cls) el.classList.add(cls);
    if (status.anchorMissing) el.classList.add('kp-link--anchor-missing');
  }
}
