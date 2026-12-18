// M6 图谱设置的小型状态工厂（D-59）：从 settings store 抽出，避免把 store setup 推过 80-SLOC 上限。
import { ref } from 'vue';
import { schedulePreferenceSet } from '@core/ipc/preferences';
import {
  booleanSetting, normalizeColorBy, normalizeGraphHops, normalizeGraphThreshold, type GraphColorBy,
} from '@features/graph/logic';

export function createGraphPrefs() {
  const graphHops = ref(2);
  const graphThreshold = ref(3000);
  const graphColorBy = ref<GraphColorBy>('folder');
  const graphShowOrphans = ref(true);
  const graphShowDangling = ref(false);

  function applySaved(values: Record<string, unknown>): void {
    graphHops.value = normalizeGraphHops(values['graph.hops']);
    graphThreshold.value = normalizeGraphThreshold(values['graph.nodeThreshold']);
    graphColorBy.value = normalizeColorBy(values['graph.colorBy']);
    graphShowOrphans.value = booleanSetting(values['graph.showOrphans'], true);
    graphShowDangling.value = booleanSetting(values['graph.showDangling'], false);
  }
  function setGraphHops(value: number): void {
    graphHops.value = normalizeGraphHops(value);
    schedulePreferenceSet({ 'graph.hops': graphHops.value });
  }
  function setGraphThreshold(value: number): void {
    graphThreshold.value = normalizeGraphThreshold(value);
    schedulePreferenceSet({ 'graph.nodeThreshold': graphThreshold.value });
  }
  function setGraphColorBy(value: GraphColorBy): void {
    graphColorBy.value = value;
    schedulePreferenceSet({ 'graph.colorBy': value });
  }
  function setGraphShowOrphans(value: boolean): void {
    graphShowOrphans.value = value;
    schedulePreferenceSet({ 'graph.showOrphans': value });
  }
  function setGraphShowDangling(value: boolean): void {
    graphShowDangling.value = value;
    schedulePreferenceSet({ 'graph.showDangling': value });
  }
  return {
    graphHops, graphThreshold, graphColorBy, graphShowOrphans, graphShowDangling, applySaved,
    setGraphHops, setGraphThreshold, setGraphColorBy, setGraphShowOrphans, setGraphShowDangling,
  };
}
