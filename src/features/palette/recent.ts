/** FR-PALETTE-09：最近使用命令的权重与全局库持久化（独立模块守住 CODE-11/ESLint 函数长度）。 */
import { computed, ref, type Ref } from 'vue';
import { preferenceGet } from '@core/ipc/commands';
import { schedulePreferenceSet } from '@core/ipc/preferences';
import { asKpError } from '@core/ipc/errors';
import { COMMANDS, type PaletteCommand } from './registry';
import { PAGE_SIZE, type createCommandIndex } from './search';

export const PALETTE_RECENT_KEY = 'palette.recent';
const RECENT_LIMIT = 8;

export function createPaletteRecency() {
  const recentIds = ref<string[]>([]);
  let loaded = false;
  async function hydrate(): Promise<void> {
    if (loaded) return;
    loaded = true;
    try {
      const values = await preferenceGet([PALETTE_RECENT_KEY]);
      const raw = values.values[PALETTE_RECENT_KEY];
      if (Array.isArray(raw)) recentIds.value = raw.filter((v): v is string => typeof v === 'string').slice(0, RECENT_LIMIT);
    } catch (err) {
      console.warn('读取最近使用命令失败', asKpError(err).message);
    }
  }
  function record(id: string): void {
    recentIds.value = [id, ...recentIds.value.filter((v) => v !== id)].slice(0, RECENT_LIMIT);
    schedulePreferenceSet({ [PALETTE_RECENT_KEY]: recentIds.value });
  }
  function weightOf(id: string): number {
    const at = recentIds.value.indexOf(id);
    return at < 0 ? 0 : RECENT_LIMIT - at;
  }
  return { hydrate, record, weightOf };
}

/** FR-PALETTE-04/09：最近使用加权 + 每组默认 PAGE_SIZE 条，可展开全部。 */
export function createPaletteViews(
  query: Ref<string>, index: ReturnType<typeof createCommandIndex>, recency: ReturnType<typeof createPaletteRecency>,
) {
  const expanded = ref(false);
  const matched = computed<PaletteCommand[]>(() => {
    const trimmed = query.value.trim();
    if (trimmed === '') return [...COMMANDS];
    return index.search(trimmed).map((hit) => hit.item);
  });
  const results = computed<PaletteCommand[]>(() => {
    const weighted = matched.value.map((command, original) => ({
      command, original, weight: recency.weightOf(command.id),
    }));
    weighted.sort((a, b) => b.weight - a.weight || a.original - b.original);
    const all = weighted.map((w) => w.command);
    return expanded.value ? all : all.slice(0, PAGE_SIZE);
  });
  const canExpand = computed(() => !expanded.value && matched.value.length > PAGE_SIZE);
  function expand(): void { expanded.value = true; }
  function reset(): void { expanded.value = false; }
  return { results, canExpand, expand, reset };
}
