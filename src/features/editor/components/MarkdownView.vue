<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { renderMarkdown } from '@core/markdown/renderer';
import { applyLinkStatus, dstRelPathOf, emptyLinkStatusIndex, loadLinkStatus, type LinkStatusIndex } from '@core/markdown/linkStatus';
import { onFsModified, onIndexCompleted } from '@core/ipc/events';
import { openExternal } from '@core/ipc/externalCommands';
import { attachmentOpen } from '@core/ipc/attachCommands';
import { resolveVaultRelativePath } from '@core/markdown/assetPath';
import { asKpError } from '@core/ipc/errors';
import KpSafeHtml from '@shared/components/KpSafeHtml.vue';

/**
 * 阅读态渲染（技术方案 §7.2 ④⑤；FR-EDITOR-02/25/27、FR-TAG-05）。
 *
 * - 渲染 → 净化 → 图片策略全在 core/markdown/renderer 内完成；扩展语法（`[[x]]`/`#标签`）
 *   也在那里变成带 `data-kp-*` 的中转节点；
 * - 本组件是全项目**唯一**允许把渲染结果交给 v-html 的地方（经由 KpSafeHtml）；
 * - 事件用**容器级委托**（不逐个绑监听器）：读 `data-kp-*` 后向外抛事件；
 *   远程图片占位符的"打开"在本组件内直接走 `core/ipc/openExternal`（只交给系统浏览器，SEC-08），
 *   其余（链接/标签）由上层决定路由；
 * - **链接状态（悬空/歧义）在渲染后打标**：一次性查该笔记的出链（索引阶段的裁决结果），
 *   把状态映射成类名打到 DOM 上（见 `core/markdown/linkStatus.ts` 的"为什么不放在渲染器里"）。
 *
 * **点击语义**（FR-EDITOR-25 与 FR-EDITOR-27 的分工，本组件的判断写在一处）：
 * 带修饰键（Ctrl/Cmd）⇒ 跳转；不带修饰键且**已知悬空** ⇒ 交给上层走创建流程；其余不动作。
 */
const props = defineProps<{
  source: string;
  /** 当前笔记的 relPath：用来查它的出链状态（缺省则不查，链接保持中性样式）。 */
  relPath?: string | undefined;
  resolveAsset?: ((src: string) => string | null) | undefined;
  cacheScope?: string;
}>();

const emit = defineEmits<{
  /** 用户点击了远程图片占位符（应用内不加载；打开动作由本组件直接走 `openExternal`，emit 保留供上层/测试观测） */
  remoteImage: [src: string];
  /** 激活内部链接（`[[x]]`/`![[x]]`）：目标、形态、"是否已判定悬空"，以及**原始事件**（要读修饰键）。
   *
   * 事件必须带出去：`Ctrl/Cmd+点击` 与普通点击在这条链上语义不同（FR-EDITOR-25 vs FR-EDITOR-27），
   * 而"有没有按修饰键"只有事件知道。键盘激活（Enter/空格）没有鼠标事件 ⇒ 传 `undefined`。 */
  link: [payload: { target: string; kind: string; dangling: boolean }, event?: MouseEvent];
  /** 激活标签（`#a/b`）：显示面板用它去选中该标签（FR-TAG-05） */
  tag: [tag: string];
}>();

const html = computed(() =>
  renderMarkdown(props.source, {
    resolveAsset: props.resolveAsset,
    cacheScope: props.cacheScope,
  }),
);
const rootRef = ref<HTMLElement | null>(null);
/** 组件存活标记：异步状态回来时组件可能已卸载（不设它会在卸载后操作 DOM）。 */
let alive = true;
/** 索引/文件事件订阅的注销函数（FR-LINK-17 的实时口径：标题被删后索引完成即可重新打标）。 */
const unlisteners: (() => void)[] = [];
/** "只认最后一次请求"：连切笔记时慢的旧响应不能把状态打到新笔记上（同搜索域/标签 store 的口径）。 */
let statusSeq = 0;
/**
 * 最近一次链接裁决（点击跳转要用 `dstRelPath`，见 `handleActivate`）。
 *
 * 为什么不从 DOM 上再读一遍：DOM 只带**显示口径**的 `data-kp-link`，真实路径只存在于
 * `link_outgoing` 的结果里；把整份索引记在这里，点击时按规范化目标查一次即可。
 */
let linkIndex: LinkStatusIndex = emptyLinkStatusIndex();
/** M6 FR-ATTACH-06：点击本地图片的放大预览；只预览当前渲染里已实际加载的 <img>。 */
const previewSrc = ref<string | null>(null);
const previewZoom = ref(1);

function openPreview(src: string): void { previewSrc.value = src; previewZoom.value = 1; }
function closePreview(): void { previewSrc.value = null; }
function zoomPreview(delta: number): void { previewZoom.value = Math.min(4, Math.max(0.5, previewZoom.value + delta)); }

onBeforeUnmount(() => {
  alive = false;
  for (const off of unlisteners.splice(0)) off();
});

/** 查该笔记的出链状态并打到 DOM 上（`nextTick` 保证 KpSafeHtml 的 v-html 已落地）。 */
async function markLinkStatus(): Promise<void> {
  statusSeq += 1;
  const seq = statusSeq;
  const relPath = props.relPath;
  if (!relPath) return;
  const index = await loadLinkStatus(relPath);
  if (!alive || seq !== statusSeq) return;
  await nextTick();
  if (!alive || seq !== statusSeq || !rootRef.value) return;
  linkIndex = index;
  applyLinkStatus(rootRef.value, index);
}

/** 订阅索引完成 / 文件变更：AC-LINK-05 的"删标题后重新索引"不必等组件重挂载即可重新打标。 */
async function subscribeStatus(): Promise<void> {
  try {
    const offs = await Promise.all([
      onIndexCompleted(() => void markLinkStatus()),
      onFsModified(() => void markLinkStatus()),
    ]);
    if (!alive) {
      for (const off of offs) off();
      return;
    }
    unlisteners.push(...offs);
  } catch (err) {
    console.warn(`订阅链接状态刷新事件失败：${asKpError(err).message}`);
  }
}

// **必须挂在 onMounted 里**：setup 阶段 `rootRef` 还是 null（v-html 也还没落地），
// 那时调用会直接返回 —— 于是"悬空链接的视觉区分"静默失效（实测：4 条用例红）。
onMounted(() => {
  void markLinkStatus();
  void subscribeStatus();
});
watch(() => [props.relPath, props.source], () => void markLinkStatus());

/** 该元素现在是否已被判定为悬空（点击时据此决定"跳转"还是"创建"）。 */
function isDangling(el: Element): boolean {
  return el.classList.contains('kp-link--dangling');
}

/**
 * 远程图片占位符被激活（点击 / 回车，E2）：**交给系统默认浏览器**，应用进程不加载（SEC-08）。
 *
 * 为什么在组件里直接调 IPC 封装而不是 emit 给上层：占位符的语义是"打开这个 URL"，
 * 与上层（文件树/标签域）无关；走 `core/ipc` 只依赖 core 层，不违反 FE-02。
 * 打开失败必须可见 —— 这里降到 console.warn（与 adapter 的降级提示同一口径，R-15）。
 */
function activateRemoteImage(src: string): void {
  if (!src) return;
  emit('remoteImage', src);
  void openExternal(src).catch((err: unknown) => {
    console.warn(`打开远程图片失败：${asKpError(err).message}`);
  });
}

/**
 * 点击时的**真实跳转目标**（D2 / 10.7）：已裁决链接换成 `dstRelPath`，其余保持显示目标。
 *
 * 为什么不能一律用显示目标：`[[B]]` / `[[B|别名]]` 的 `data-kp-link` 都是"B"（显示口径），
 * 而上层（`editor.reveal` / `openNoteInNewTab`）只认识 Vault 相对路径 —— 把 "B" 交给
 * `note_read` 会报「文件不存在」（M5 真机 D2 的根因）。显示文本不动，只换事件载荷。
 * 悬空 / 歧义 / 索引未就绪时**不猜**路径，仍发原目标（创建流程用显示名，跳过失败时由上层提示）。
 * 锚点失效（`kp-link--anchor-missing`）仍是 resolved：这里照常返回真实 relPath，
 * 上层 `editor.reveal(target, 1)` 落到目标笔记顶部而不是报错（AC-LINK-05）。
 * `data-kp-anchor` 一起参与查询：同目标不同锚点的裁决可能不同，不能只按显示目标查。
 */
function linkTargetOf(link: Element, dangling: boolean): string {
  const displayTarget = link.getAttribute('data-kp-link') ?? '';
  if (dangling) return displayTarget;
  return dstRelPathOf(linkIndex, displayTarget, link.getAttribute('data-kp-anchor')) ?? displayTarget;
}

function handleActivate(event: Event): void {
  const target = event.target as HTMLElement | null;
  // SEC-07 / D-68：普通 Markdown 外链禁止在 WebView 内导航，只交受信 open_external 白名单；
  // 页内 #锚点保留默认滚动；其他非 http(s)/mailto 的相对链接也不得把应用导航走。
  const anchor = target?.closest('a[href]');
  if (anchor) {
    const href = anchor.getAttribute('href') ?? '';
    if (href.startsWith('#')) return;
    event.preventDefault();
    if (/^(?:https?:|mailto:)/i.test(href)) {
      void openExternal(href).catch((err: unknown) => {
        console.warn(`打开外部链接失败：${asKpError(err).message}`);
      });
    }
    return;
  }
  const remote = target?.closest('[data-kp-remote-src]');
  if (remote) {
    activateRemoteImage(remote.getAttribute('data-kp-remote-src') ?? '');
    return;
  }
  const pdf = target?.closest('[data-kp-embed-pdf]');
  if (pdf) {
    const relPath = pdf.getAttribute('data-kp-embed-pdf') ?? '';
    const vaultRelative = relPath ? resolveVaultRelativePath(props.relPath ?? '', relPath) : null;
    if (vaultRelative) {
      void attachmentOpen(vaultRelative).catch((err: unknown) => {
        console.warn(`打开 PDF 附件失败：${asKpError(err).message}`);
      });
    }
    return;
  }
  const image = target?.closest('img[src]');
  if (image) {
    openPreview(image.getAttribute('src') ?? '');
    return;
  }
  const tag = target?.closest('[data-kp-tag]');
  if (tag) {
    emit('tag', tag.getAttribute('data-kp-tag') ?? '');
    return;
  }
  const link = target?.closest('[data-kp-link]');
  if (!link) return;
  const mouse = event as MouseEvent;
  const withModifier = mouse.ctrlKey === true || mouse.metaKey === true;
  const dangling = isDangling(link);
  if (!withModifier && !dangling) return;
  emit(
    'link',
    {
      target: linkTargetOf(link, dangling),
      kind: link.getAttribute('data-kp-kind') ?? 'link',
      dangling,
    },
    event instanceof MouseEvent ? event : undefined,
  );
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' || event.key === ' ') {
    handleActivate(event);
  }
}
</script>

<template>
  <article ref="rootRef" class="kp-markdown" @click="handleActivate" @keydown="onKeydown">
    <KpSafeHtml :html="html" />
  </article>
  <div v-if="previewSrc" class="kp-image-lightbox" data-testid="image-lightbox" role="dialog" aria-label="图片预览" @click.self="closePreview">
    <img :src="previewSrc" alt="图片预览" :style="{ transform: `scale(${previewZoom})` }">
    <div class="kp-image-lightbox__actions">
      <button type="button" data-testid="image-zoom-out" @click="zoomPreview(-0.25)">缩小</button>
      <button type="button" data-testid="image-zoom-in" @click="zoomPreview(0.25)">放大</button>
      <button type="button" data-testid="image-close" @click="closePreview">关闭</button>
    </div>
  </div>
</template>

<style scoped>
.kp-markdown { line-height: 1.7; word-break: break-word; }
.kp-markdown :deep(.kp-remote-image) { display: inline-block; padding: 2px 8px; border: 1px dashed currentcolor; border-radius: 4px; cursor: pointer; opacity: 0.8; }
.kp-markdown :deep(.kp-link) { color: var(--kp-hl-link); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
.kp-markdown :deep(.kp-link[data-kp-kind='embed']) { color: var(--kp-hl-keyword); }
/* FR-EDITOR-27：悬空用虚线下划线 + 降饱和，与正常链接一眼可分 */
.kp-markdown :deep(.kp-link--dangling) { color: var(--kp-muted); text-decoration-style: dashed; }
.kp-markdown :deep(.kp-link--ambiguous) { color: var(--kp-hl-number); text-decoration-style: dotted; }
.kp-markdown :deep(.kp-link--dangling)::after { content: ' ⚠'; font-size: 0.8em; }
/* FR-LINK-03/04 / AC-LINK-05：锚点失效仍是可跳链接，用波浪线 + 警示底色 + 文字标记（不是悬空） */
.kp-markdown :deep(.kp-link--anchor-missing) { color: var(--kp-hl-number); text-decoration-style: wavy; background: var(--kp-accent-weak); border-radius: 2px; }
.kp-markdown :deep(.kp-link--anchor-missing)::after { content: ' ⚠ 锚点失效'; font-size: 0.8em; }
.kp-markdown :deep(.kp-tag) { color: var(--kp-hl-string); background: var(--kp-accent-weak); border-radius: 3px; padding: 0 4px; cursor: pointer; }

/* ── 代码块高亮（FR-EDITOR-44 / DEBT-18）：class 全部是 kp-hl-*，沿用上面的浅色主题 ── */
.kp-image-lightbox { position: fixed; inset: 0; z-index: 150; display: flex; align-items: center; justify-content: center; background: rgb(0 0 0 / 65%); }
.kp-image-lightbox img { max-width: 82vw; max-height: 78vh; transition: transform 0.12s ease; box-shadow: 0 4px 24px rgb(0 0 0 / 40%); }
.kp-image-lightbox__actions { position: absolute; bottom: 24px; display: flex; gap: 8px; }
.kp-markdown :deep(.kp-embed-image) { max-width: 100%; cursor: zoom-in; }
.kp-markdown :deep(.kp-embed-pdf) { display: inline-block; padding: 2px 8px; border: 1px solid var(--kp-border); border-radius: 4px; cursor: pointer; color: var(--kp-hl-link); }
.kp-markdown :deep(.kp-embed-audio), .kp-markdown :deep(.kp-embed-video) { max-width: 100%; }
.kp-markdown :deep(img[src]) { cursor: zoom-in; }
.kp-markdown :deep(pre.kp-pre) { background: var(--kp-code-bg); color: var(--kp-fg); border: 1px solid var(--kp-border, #eee); border-radius: 4px; padding: 8px 10px; overflow: auto; }
.kp-markdown :deep(code.kp-hl) { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: var(--kp-editor-font-size, 13px); line-height: var(--kp-editor-line-height, 1.5); }
.kp-markdown :deep(.kp-hl-keyword) { color: var(--kp-hl-keyword); font-weight: 600; }
.kp-markdown :deep(.kp-hl-string) { color: var(--kp-hl-string); }
.kp-markdown :deep(.kp-hl-comment) { color: var(--kp-hl-comment); font-style: italic; }
.kp-markdown :deep(.kp-hl-number) { color: var(--kp-hl-number); }
.kp-markdown :deep(.kp-hl-literal) { color: var(--kp-hl-literal); }
.kp-markdown :deep(.kp-hl-var) { color: var(--kp-hl-var); }
.kp-markdown :deep(.kp-hl-heading) { color: var(--kp-hl-heading); font-weight: 600; }
.kp-markdown :deep(.kp-hl-quote) { color: var(--kp-hl-comment); font-style: italic; }
.kp-markdown :deep(.kp-hl-list) { color: var(--kp-hl-keyword); }
.kp-markdown :deep(.kp-hl-code) { color: var(--kp-hl-code); }
.kp-markdown :deep(.kp-hl-link) { color: var(--kp-hl-link); }
.kp-markdown :deep(.kp-hl-url) { color: var(--kp-hl-url); text-decoration: underline; }
.kp-markdown :deep(.kp-hl-strong) { font-weight: 700; }
.kp-markdown :deep(.kp-hl-em) { font-style: italic; }
</style>
