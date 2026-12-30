<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { linkOutgoing, type OutgoingLink } from '@core/ipc/linkCommands';
import { onFsModified, onIndexCompleted } from '@core/ipc/events';
import { asKpError } from '@core/ipc/errors';

/**
 * 编辑器里的**锚点失效警示条**（FR-LINK-03/04 / AC-LINK-05）。
 *
 * 阅读态由 `kp-link--anchor-missing` 打标；纯编辑态看不到渲染后的链接，因此这里用同一份
 * `link_outgoing`（索引裁决）把 `status='resolved' && anchorMissing` 的出链列成可点击清单：
 * 显示行号 / 目标 / 锚点，点击定位到来源行（与反链/搜索共用 `editor.reveal` 通路）。
 *
 * 刷新时机：切换笔记（relPath 变化）、保存完成（父组件把 mtime/保存态拼进 refreshKey）、
 * 以及索引完成 / 文件变更事件（索引是异步的，保存后锚点失效要等重新裁决才反映出来）。
 */
const props = defineProps<{
  relPath?: string | null;
  refreshKey?: string | number;
}>();
const emit = defineEmits<{ reveal: [line: number] }>();

interface AnchorWarning {
  line: number;
  targetRef: string;
  anchor: string;
}

const warnings = ref<AnchorWarning[]>([]);
const error = ref<string | null>(null);
/** 只认最后一次请求：连切笔记时慢的旧响应不能把警示打到新笔记上（与阅读态打标一致）。 */
let seq = 0;
let alive = true;
const unlisteners: (() => void)[] = [];

/** 从出链里筛出锚点失效项；悬空/歧义不算（目标都不确定，谈不上锚点）。 */
function anchorWarningsOf(links: OutgoingLink[]): AnchorWarning[] {
  return links
    .filter((link) => link.status === 'resolved' && link.anchorMissing === true && Boolean(link.anchor))
    .map((link) => ({ line: link.line, targetRef: link.targetRef, anchor: link.anchor ?? '' }));
}

async function load(): Promise<void> {
  seq += 1;
  const mine = seq;
  const relPath = props.relPath ?? null;
  if (!relPath) {
    warnings.value = [];
    error.value = null;
    return;
  }
  try {
    const links = await linkOutgoing(relPath);
    if (!alive || mine !== seq || (props.relPath ?? null) !== relPath) return;
    warnings.value = anchorWarningsOf(links);
    error.value = null;
  } catch (err) {
    if (!alive || mine !== seq) return;
    warnings.value = [];
    // R-15：失败要说出来（红字在警示条里），不能用"没有警示"冒充"没有锚点失效"。
    error.value = asKpError(err).message;
  }
}

/** 订阅索引完成 / 文件变更（索引异步更新后重新查询）。订阅失败只在控制台留痕，不拖垮编辑。 */
async function subscribe(): Promise<void> {
  try {
    const offs = await Promise.all([
      onIndexCompleted(() => { void load(); }),
      onFsModified(() => { void load(); }),
    ]);
    if (!alive) {
      for (const off of offs) off();
      return;
    }
    unlisteners.push(...offs);
  } catch (err) {
    console.warn(`订阅链接警示刷新事件失败：${asKpError(err).message}`);
  }
}

onMounted(() => {
  void load();
  void subscribe();
});
onBeforeUnmount(() => {
  alive = false;
  seq += 1;
  for (const off of unlisteners.splice(0)) off();
});
// 切笔记 / 保存完成都会改变这两个值；内容本身未保存时不重复查（索引还没变）。
watch(() => [props.relPath ?? null, props.refreshKey ?? ''], () => { void load(); });
</script>

<template>
  <div v-if="warnings.length || error" class="kp-link-warnings" data-testid="link-warnings" role="status">
    <template v-if="warnings.length">
      <strong class="kp-link-warnings__title" data-testid="link-warnings-title">
        锚点失效警示（{{ warnings.length }}）
      </strong>
      <span class="kp-link-warnings__hint">
        目标笔记仍在，但下列链接的标题 / 块 ID 已不存在：点击定位到来源行，跳转将落在目标笔记顶部。
      </span>
      <ul class="kp-link-warnings__list">
        <li v-for="(w, i) in warnings" :key="`${w.line}-${w.targetRef}-${w.anchor}-${i}`">
          <button
            type="button"
            class="kp-link-warnings__item"
            data-testid="link-warning-item"
            :data-line="w.line"
            :data-target="w.targetRef"
            :data-anchor="w.anchor"
            @click="emit('reveal', w.line)"
          >
            第 {{ w.line }} 行 · [[{{ w.targetRef }}#{{ w.anchor }}]]
          </button>
        </li>
      </ul>
    </template>
    <p v-if="error" class="kp-link-warnings__error" data-testid="link-warnings-error">
      锚点警示加载失败：{{ error }}
    </p>
  </div>
</template>

<style scoped>
.kp-link-warnings { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding: 6px 10px; background: #fff7e6; border-top: 1px solid #ffd591; border-bottom: 1px solid #ffd591; font-size: 12px; color: #8a4b00; }
.kp-link-warnings__title { font-weight: 600; }
.kp-link-warnings__hint { color: #8a6a3a; }
.kp-link-warnings__list { display: flex; flex-wrap: wrap; gap: 4px 8px; margin: 0; padding: 0; list-style: none; }
.kp-link-warnings__item { padding: 1px 6px; background: #fff; border: 1px solid #ffd591; border-radius: 3px; color: #8a4b00; cursor: pointer; font-size: 12px; }
.kp-link-warnings__item:hover { background: #ffe7ba; }
.kp-link-warnings__error { margin: 0; color: #b00020; }
</style>
