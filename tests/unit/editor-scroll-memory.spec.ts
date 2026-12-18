import { mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { useEditorScrollMemory } from '@features/editor/composables/useEditorScrollMemory';

describe('FR-LAYOUT-05：editor 滚动位置记忆（cm-scroller）', () => {
  it('挂载按当前笔记恢复 scrollTop；切换前先记旧位置、再恢复新位置；卸载解绑 scroll 监听', async () => {
    const current = ref<string | null>('a.md');
    const saved: Record<string, number> = { 'a.md': 120, 'b.md': 40 };
    const remember = vi.fn((relPath: string, top: number) => { saved[relPath] = top; });
    const Harness = defineComponent({
      setup() {
        const host = ref<HTMLElement | null>(null);
        useEditorScrollMemory({
          host, relPath: () => current.value,
          scrollTopFor: (rel) => saved[rel] ?? 0, rememberScroll: remember,
        });
        return { host };
      },
      template: '<div ref="host"><div class="cm-scroller"></div></div>',
    });
    const w = mount(Harness);
    await nextTick(); await nextTick();
    const scroller = w.get('.cm-scroller').element as HTMLElement;
    expect(scroller.scrollTop).toBe(120);
    scroller.scrollTop = 500; scroller.dispatchEvent(new Event('scroll'));
    expect(saved['a.md']).toBe(500);
    current.value = 'b.md'; await nextTick(); await nextTick();
    expect(scroller.scrollTop).toBe(40);
    const before = remember.mock.calls.length;
    w.unmount(); scroller.dispatchEvent(new Event('scroll'));
    expect(remember.mock.calls.length).toBe(before);
  });
});
