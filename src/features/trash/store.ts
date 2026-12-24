// 回收站视图状态（M7 FR-TRASH-03/04/06/08）：列表/分页/恢复/彻底删除/清空。
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { asKpError } from '@core/ipc/errors';
import {
  trashDeletePermanent, trashEmpty, trashList, trashRestore,
  type RestoreConflictPolicy, type RestoreResult, type TrashItem,
} from '@core/ipc/trashCommands';

export const useTrashStore = defineStore('trash', () => {
  const visible = ref(false), items = ref<TrashItem[]>([]), total = ref(0), page = ref(1);
  const pageSize = ref(50), warnings = ref<string[]>([]), loading = ref(false), busy = ref(false);
  const error = ref<string | null>(null);
  let seq = 0;

  const totalPages = computed(() => Math.max(1, Math.ceil(total.value / Math.max(1, pageSize.value))));

  async function load(target = page.value): Promise<void> {
    const my = ++seq;
    loading.value = true;
    error.value = null;
    try {
      const res = await trashList(Math.max(1, target));
      if (my !== seq) return;
      items.value = res.items;
      total.value = res.total;
      page.value = res.page;
      pageSize.value = res.pageSize;
      warnings.value = res.warnings;
    } catch (err) {
      if (my === seq) {
        error.value = asKpError(err).message;
        items.value = [];
      }
    } finally {
      if (my === seq) loading.value = false;
    }
  }

  async function open(): Promise<void> {
    visible.value = true;
    await load(1);
  }

  function close(): void {
    seq += 1;
    visible.value = false;
    items.value = [];
    total.value = 0;
    page.value = 1;
    warnings.value = [];
    error.value = null;
    loading.value = false;
  }

  async function reloadAfterMutation(): Promise<void> {
    if (items.value.length === 1 && page.value > 1) page.value -= 1;
    await load(page.value);
  }

  async function restore(id: string, policy?: RestoreConflictPolicy): Promise<RestoreResult> {
    busy.value = true;
    try {
      const result = await trashRestore(id, policy);
      await reloadAfterMutation();
      return result;
    } finally {
      busy.value = false;
    }
  }

  async function remove(id: string): Promise<void> {
    busy.value = true;
    try {
      await trashDeletePermanent(id);
      await reloadAfterMutation();
    } finally {
      busy.value = false;
    }
  }

  async function empty(): Promise<void> {
    busy.value = true;
    try {
      await trashEmpty();
      await load(1);
    } finally {
      busy.value = false;
    }
  }

  return { visible, items, total, page, pageSize, warnings, loading, busy, error, totalPages,
    load, open, close, restore, remove, empty };
});
