<script setup lang="ts">
import { computed, ref } from 'vue';
import { SORT_OPTIONS, EMPTY_HINTS, appliedFilterChips, type SearchSort } from '../logic';
import { useSearchStore } from '../stores/search';
import { attachmentOpen } from '@core/ipc/attachCommands';
import { asKpError } from '@core/ipc/errors';
import SearchResultItem from './SearchResultItem.vue';

/**
 * 搜索面板（FR-SEARCH-01~11）。
 *
 * 键盘：↑/↓ 移动选中项、Enter 打开选中项、Esc 关闭面板；输入防抖与"取消上一次"在 store 里。
 * **导航不在这里**：本组件只 emit `open(relPath, line)`，由 WorkspaceLayout 交给
 * `editor.reveal`（与反链面板同一条既有通路）。
 */
const store = useSearchStore();
const emit = defineEmits<{
  open: [relPath: string, line: number, range?: { start: number; end: number }];
  close: [];
}>();
const input = ref<HTMLInputElement | null>(null);

const errorKind = computed(() => store.error?.kind ?? null);
const appliedFilters = computed(() => appliedFilterChips(store.query));

function onInput(event: Event): void {
  store.setQuery((event.target as HTMLInputElement).value);
}

function onSort(event: Event): void {
  store.setSort((event.target as HTMLSelectElement).value as SearchSort);
}

function onMode(event: Event): void {
  store.setMatchMode((event.target as HTMLSelectElement).value as 'all' | 'any');
}

/** 用户以 Enter/点击正式打开一条结果后才确认查询历史（避免防抖中间词灌满历史）。 */
function openResult(relPath: string, line: number, range?: { start: number; end: number }): void {
  void store.recordCurrentSearch();
  emit('open', relPath, line, range);
}

/** FR-ATTACH-12：附件文件名命中是独立结果区；点击用系统默认程序打开（不走笔记全文结果）。 */
function openAttachmentHit(relPath: string): void {
  void store.recordCurrentSearch();
  void attachmentOpen(relPath).catch((err: unknown) => {
    console.warn(`打开附件失败：${asKpError(err).message}`);
  });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') store.moveSelection(1);
  else if (event.key === 'ArrowUp') store.moveSelection(-1);
  else if (event.key === 'Enter') {
    const item = store.selectedItem();
    if (item) openResult(item.relPath, store.hitLineFor(item), store.hitRangeFor(item));
  } else if (event.key === 'Escape') emit('close');
  else return;
  event.preventDefault();
}

function focusInput(): void {
  input.value?.focus();
}

async function onClearHistory(): Promise<void> {
  if (!window.confirm('清空全部搜索历史？')) return;
  await store.clearHistory();
}

defineExpose({ focusInput });
</script>

<template>
  <section class="kp-search" data-testid="search-panel">
    <div class="kp-search__bar">
      <input
        ref="input"
        class="kp-search__input"
        data-testid="search-input"
        type="search"
        placeholder="搜索全文…（Enter 打开选中项，Esc 关闭）"
        :value="store.query"
        @input="onInput"
        @keydown="onKeydown"
      >
      <select
        class="kp-search__select"
        data-testid="search-sort"
        :value="store.sort"
        aria-label="排序方式"
        @change="onSort"
      >
        <option v-for="opt in SORT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
      </select>
      <select
        class="kp-search__select"
        data-testid="search-mode"
        :value="store.matchMode"
        aria-label="匹配模式"
        @change="onMode"
      >
        <option value="all">全部词（AND）</option>
        <option value="any">任一词（OR）</option>
      </select>
      <button type="button" data-testid="search-close" @click="emit('close')">关闭</button>
    </div>

    <div v-if="appliedFilters.length > 0" class="kp-search__applied" data-testid="search-applied-filters">
      <span>已应用过滤：</span><span v-for="f in appliedFilters" :key="f.key + f.label" class="kp-search__chip">{{ f.label }}</span>
    </div>

    <div v-if="store.history.length > 0 || store.historyError" class="kp-search__history" data-testid="search-history">
      <span v-if="store.history.length > 0">最近搜索：</span>
      <button v-for="item in store.history" :key="item" type="button" data-testid="search-history-item" @click="store.setQuery(item); focusInput()">{{ item }}</button>
      <button v-if="store.history.length > 0" type="button" data-testid="search-history-clear" @click="onClearHistory">清空历史</button>
      <span v-if="store.historyError" role="alert">{{ store.historyError }}</span>
    </div>

    <p v-if="store.error" class="kp-search__error" :data-kind="errorKind" data-testid="search-error">
      <strong>{{ store.error.title }}</strong>：{{ store.error.message }}
    </p>
    <p v-else-if="store.loading" class="kp-search__hint" data-testid="search-loading">搜索中…</p>

    <ul v-if="store.results.length > 0" class="kp-search__list">
      <SearchResultItem
        v-for="(item, i) in store.results"
        :key="item.relPath"
        :item="item"
        :expanded="store.expanded.includes(item.relPath)"
        :selected="i === store.selected"
        @open="openResult"
        @toggle="(relPath) => store.toggleExpand(relPath)"
      />
    </ul>

    <section v-if="store.attachmentHits.length > 0" class="kp-search__attachments" data-testid="attachment-name-results">
      <p>附件文件名命中（{{ store.attachmentHits.length }}）</p>
      <ul>
        <li v-for="hit in store.attachmentHits" :key="hit.relPath" data-testid="attachment-name-hit">
          <button type="button" @click="openAttachmentHit(hit.relPath)">{{ hit.name }}</button>
          <small>{{ hit.relPath }}</small>
        </li>
      </ul>
    </section>

    <div v-if="store.isEmpty" class="kp-search__empty" data-testid="search-empty">
      <p>没有命中。可以试试：</p>
      <ul>
        <li v-for="(hint, i) in EMPTY_HINTS" :key="i">{{ hint }}</li>
      </ul>
    </div>

    <p class="kp-search__total" data-testid="search-total">
      <span v-if="store.searched">共 {{ store.total }} 条</span>
      <button
        v-if="store.hasMore"
        type="button"
        data-testid="search-more"
        :disabled="store.loading"
        @click="store.loadMore()"
      >
        加载更多
      </button>
    </p>
  </section>
</template>

<style scoped>
.kp-search { width: 380px; min-width: 300px; display: flex; flex-direction: column; height: 100%; border-left: 1px solid var(--kp-border, #ddd); overflow: hidden; }
.kp-search__bar { display: flex; gap: 6px; padding: 6px; border-bottom: 1px solid var(--kp-border, #eee); }
.kp-search__input { flex: 1; min-width: 0; }
.kp-search__list { flex: 1; overflow: auto; margin: 0; padding: 0; list-style: none; }
.kp-search__error { margin: 6px 8px; padding: 6px 8px; font-size: 12px; border-left: 3px solid #b00020; background: #fdecea; }
.kp-search__error[data-kind='too-broad'] { border-left-color: #b26a00; background: #fff4e5; }
.kp-search__error[data-kind='syntax'] { border-left-color: #b00020; background: #fdecea; }
.kp-search__hint, .kp-search__total { margin: 6px 8px; font-size: 12px; color: #666; }
.kp-search__empty { margin: 8px; font-size: 12px; color: #666; }
.kp-search__empty ul { margin: 4px 0 0; padding-left: 18px; }
.kp-search__history { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 4px 8px; font-size: 12px; border-bottom: 1px solid var(--kp-border, #eee); }
.kp-search__applied { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 8px; font-size: 12px; color: var(--kp-muted); }
.kp-search__chip { border: 1px solid var(--kp-border, #ddd); border-radius: 3px; padding: 0 4px; }
.kp-search__history button { font-size: 11px; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kp-search__attachments { margin: 4px 8px; font-size: 12px; }
.kp-search__attachments p { margin: 2px 0; }
.kp-search__attachments ul { margin: 0; padding-left: 16px; }
.kp-search__attachments small { margin-left: 4px; color: var(--kp-muted, #888); }
</style>
