// FR-LAYOUT-05：把编辑器 .cm-scroller 的滚动位置记到 editor store（随 ui.editorSession 持久化）。
// 监听必须在 useEditorBufferSync 之前注册：先抓切换前的旧 scrollTop，再让缓冲区把内容灌进内核。
import { nextTick, onBeforeUnmount, onMounted, watch, type Ref } from 'vue';

export function useEditorScrollMemory(opts: {
  host: Ref<HTMLElement | null>;
  relPath: () => string | null;
  scrollTopFor: (relPath: string) => number;
  rememberScroll: (relPath: string, top: number) => void;
}): void {
  let scroller: HTMLElement | null = null;
  const onScroll = (): void => {
    const rel = opts.relPath(); if (rel !== null && scroller !== null) opts.rememberScroll(rel, scroller.scrollTop);
  };
  function attach(): void {
    if (scroller !== null) return;
    scroller = opts.host.value?.querySelector<HTMLElement>('.cm-scroller') ?? null;
    scroller?.addEventListener('scroll', onScroll, { passive: true });
  }
  function apply(relPath: string | null): void {
    if (scroller !== null && relPath !== null) scroller.scrollTop = opts.scrollTopFor(relPath);
  }
  onMounted(() => { void nextTick(() => { attach(); apply(opts.relPath()); }); });
  onBeforeUnmount(() => { scroller?.removeEventListener('scroll', onScroll); scroller = null; });
  watch(opts.relPath, (next, prev) => {
    if (prev && scroller !== null) opts.rememberScroll(prev, scroller.scrollTop);
    void nextTick(() => { attach(); apply(next); });
  });
}
