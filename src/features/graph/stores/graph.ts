//! 图谱状态（M6 批次 2/3）：可见性、模式、过滤、降级与请求竞态。
//! 跨 feature 的接线（打开笔记 / 幽灵创建）由 GraphView 抛事件，布局层接。

import { ref } from 'vue';
import { defineStore } from 'pinia';
import { preferenceGet } from '@core/ipc/commands';
import { asKpError } from '@core/ipc/errors';
import {
  graphFull, graphLocal, isGraphTooLarge,
  type GraphData, type GraphFilters, type GraphTooLarge,
} from '@core/ipc/graphCommands';
import {
  booleanSetting, GRAPH_PREF_KEYS, normalizeColorBy, normalizeGraphHops, normalizeGraphThreshold,
  parseFilterList, type GraphColorBy,
} from '../logic';

export type GraphMode = 'global' | 'local';

export const useGraphStore = defineStore('graph', () => {
  const visible = ref(false);
  const mode = ref<GraphMode>('global');
  const activeCenter = ref<string | null>(null);
  const data = ref<GraphData | null>(null);
  const tooLarge = ref<GraphTooLarge | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const filterFolders = ref('');
  const filterTags = ref('');
  const pathGlob = ref('');
  const hops = ref(2);
  const threshold = ref(3000);
  const colorBy = ref<GraphColorBy>('folder');
  const showOrphans = ref(true);
  const showDangling = ref(false);
  const showEmbeds = ref(true);
  let seq = 0;

  function currentFilters(): GraphFilters {
    const f: GraphFilters = {
      folders: parseFilterList(filterFolders.value),
      tags: parseFilterList(filterTags.value, true),
      showOrphans: showOrphans.value,
      showDangling: showDangling.value,
      showEmbeds: showEmbeds.value,
    };
    const glob = pathGlob.value.trim();
    if (glob.length > 0) f.pathGlob = glob;
    return f;
  }

  /** 每次加载前刷新设置（可能刚在设置页改过）；失败保留当前/默认值并留痕。 */
  async function refreshSettings(): Promise<void> {
    try {
      const out = await preferenceGet([...GRAPH_PREF_KEYS]);
      const v = out.values;
      hops.value = normalizeGraphHops(v['graph.hops']);
      threshold.value = normalizeGraphThreshold(v['graph.nodeThreshold']);
      colorBy.value = normalizeColorBy(v['graph.colorBy']);
      showOrphans.value = booleanSetting(v['graph.showOrphans'], true);
      showDangling.value = booleanSetting(v['graph.showDangling'], false);
    } catch (err) {
      console.warn('图谱设置读取失败，使用当前值', asKpError(err).message);
    }
  }

  async function loadGlobal(): Promise<void> {
    const my = ++seq;
    loading.value = true;
    error.value = null;
    try {
      const result = await graphFull(currentFilters(), threshold.value);
      if (my !== seq) return;
      if (isGraphTooLarge(result)) {
        data.value = null;
        tooLarge.value = result;
      } else {
        tooLarge.value = null;
        data.value = result;
      }
    } catch (err) {
      if (my === seq) { error.value = asKpError(err).message; data.value = null; tooLarge.value = null; }
    } finally {
      if (my === seq) loading.value = false;
    }
  }

  async function loadLocal(center: string): Promise<void> {
    const my = ++seq;
    loading.value = true;
    error.value = null;
    try {
      const result = await graphLocal(center, hops.value, currentFilters());
      if (my !== seq) return;
      tooLarge.value = null;
      data.value = result;
    } catch (err) {
      if (my === seq) { error.value = asKpError(err).message; data.value = null; tooLarge.value = null; }
    } finally {
      if (my === seq) loading.value = false;
    }
  }

  async function reload(): Promise<void> {
    if (mode.value === 'local' && activeCenter.value !== null) await loadLocal(activeCenter.value);
    else await loadGlobal();
  }

  async function openGlobal(): Promise<void> {
    mode.value = 'global';
    activeCenter.value = null;
    visible.value = true;
    await refreshSettings();
    await loadGlobal();
  }

  async function openLocal(center: string): Promise<void> {
    mode.value = 'local';
    activeCenter.value = center;
    visible.value = true;
    await refreshSettings();
    await loadLocal(center);
  }

  /** 降级提示里用户确认后的强制渲染：阈值放宽到当前过滤后节点数。 */
  async function forceRender(): Promise<void> {
    if (tooLarge.value === null) return;
    const my = ++seq;
    const limit = Math.min(100_000, Math.max(threshold.value, tooLarge.value.nodeCount));
    loading.value = true;
    error.value = null;
    try {
      const result = await graphFull(currentFilters(), limit);
      if (my !== seq) return;
      if (isGraphTooLarge(result)) tooLarge.value = result;
      else { tooLarge.value = null; data.value = result; }
    } catch (err) {
      if (my === seq) error.value = asKpError(err).message;
    } finally {
      if (my === seq) loading.value = false;
    }
  }

  function clearFilters(): void {
    filterFolders.value = ''; filterTags.value = ''; pathGlob.value = '';
    showOrphans.value = true; showDangling.value = false; showEmbeds.value = true;
  }

  function close(): void {
    seq += 1;
    visible.value = false; data.value = null; tooLarge.value = null; error.value = null; loading.value = false;
  }

  return {
    visible, mode, activeCenter, data, tooLarge, loading, error, filterFolders, filterTags, pathGlob,
    hops, threshold, colorBy, showOrphans, showDangling, showEmbeds,
    currentFilters, clearFilters, reload, openGlobal, openLocal, forceRender, close,
  };
});
