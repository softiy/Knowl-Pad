// FR-LAYOUT-05：编辑器滚动位置的内存状态（从 editor store 的 setup 函数拆出，兼顾 max-lines-per-function）。
import { ref } from 'vue';
export function createEditorScrollMemory() {
  const scrollTops = ref<Record<string, number>>({});
  function rememberScroll(relPath: string, top: number): void {
    const value = Number.isFinite(top) ? Math.max(0, Math.round(top)) : 0;
    if (scrollTops.value[relPath] === value) return;
    scrollTops.value = { ...scrollTops.value, [relPath]: value };
  }
  function scrollTopFor(relPath: string): number { return scrollTops.value[relPath] ?? 0; }
  function setScrollTops(map: Record<string, number>): void { scrollTops.value = { ...map }; }
  function moveScroll(relPath: string, nextRelPath: string): void {
    if (relPath === nextRelPath || !(relPath in scrollTops.value)) return;
    const map = { ...scrollTops.value }; const value = map[relPath];
    delete map[relPath]; map[nextRelPath] = value ?? 0; scrollTops.value = map;
  }
  function forgetScroll(relPath: string): void {
    if (!(relPath in scrollTops.value)) return;
    const map = { ...scrollTops.value }; delete map[relPath]; scrollTops.value = map;
  }
  function clearScrolls(): void { scrollTops.value = {}; }
  return { scrollTops, rememberScroll, scrollTopFor, setScrollTops, moveScroll, forgetScroll, clearScrolls };
}
