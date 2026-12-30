<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import BacklinkPanel from './BacklinkPanel.vue';
import RewriteConfirmDialog from './RewriteConfirmDialog.vue';
import LinkFormatDialog from './LinkFormatDialog.vue';
import NoteContextPanel from './NoteContextPanel.vue';
import UnlinkedMentionsPanel from './UnlinkedMentionsPanel.vue';
import { useLinksStore } from '../stores/links';
import { linkResolveAmbiguous } from '@core/ipc/linkCommands';
import { asKpError } from '@core/ipc/errors';

/**
 * 链接面板容器（FR-LINK-10~22）。
 *
 * 四个页签：反链（当前笔记）/ 悬空 / 歧义 / 孤立。数据全部来自索引库实时查询（FR-LINK-17），
 * store 订阅索引与文件事件并防抖刷新（1 秒内可见）。
 */
const props = defineProps<{ activeRelPath?: string | null }>();
const emit = defineEmits<{
  (e: 'open', payload: { relPath: string; line: number }): void;
  /** FR-LINK-20 后半：悬空目标由上层走既有“新建笔记”对话框流程（同幽灵节点 / FR-FILE-14）。 */
  (e: 'create', targetRef: string): void;
}>();

const links = useLinksStore();
const tab = ref<'backlinks' | 'dangling' | 'ambiguous' | 'orphans' | 'outgoing' | 'tags' | 'properties' | 'unlinked'>('backlinks');
/** 每条歧义链接各自选择的目标（按 linkId 记录）：组内逐条处理，不整组一起改（AC-LINK-04）。 */
const chose = ref<Record<number, string>>({});
/** 正在改写的那一条（只禁用该行按钮，其余行仍可操作）。 */
const resolvingId = ref<number | null>(null);
const actionError = ref<string | null>(null);

/**
 * 只把**这一条**歧义链接指定为目标（FR-LINK-22 / AC-LINK-04 / AC-LINK-05）。
 *
 * 后端按 link_id 精确改写那一处，不碰同组其它引用；同组其它行的选择与状态保持不变。
 * 失败时把原因显示在面板顶部（R-15：不空吞），并保留该行选择便于重试。
 */
async function resolveOne(linkId: number): Promise<void> {
  const target = chose.value[linkId];
  if (!target || resolvingId.value !== null) return;
  actionError.value = null;
  resolvingId.value = linkId;
  try {
    await linkResolveAmbiguous(linkId, target);
    delete chose.value[linkId];
  } catch (err) {
    actionError.value = asKpError(err).message;
  } finally {
    resolvingId.value = null;
  }
  await links.refresh();
}

onMounted(async () => {
  await links.subscribe();
  await links.setActive(props.activeRelPath ?? null);
  await links.refresh();
});

/**
 * 编辑区切换当前笔记时必须跟着换反链（9.6 的「串状态」另一半）。
 *
 * 此前只在 onMounted 取一次 activeRelPath：之后打开别的笔记，面板仍显示上一篇的反链；
 * 关闭当前笔记后还会停在旧列表（setActive(null) 只清空、不查 IPC，代价为零）。
 */
watch(
  () => props.activeRelPath ?? null,
  (relPath) => {
    void links.setActive(relPath);
  },
);

onUnmounted(() => links.dispose());

</script>

<template>
  <aside class="kp-links" data-testid="links-panel">
    <nav class="kp-links__tabs">
      <button type="button" data-testid="links-tab-backlinks" @click="tab = 'backlinks'">
        反链 {{ links.totals.backlinks }}
      </button>
      <button type="button" data-testid="links-tab-dangling" @click="tab = 'dangling'">
        悬空 {{ links.totals.dangling }}
      </button>
      <button type="button" data-testid="links-tab-ambiguous" @click="tab = 'ambiguous'">
        歧义 {{ links.totals.ambiguous }}
      </button>
      <button type="button" data-testid="links-tab-orphans" @click="tab = 'orphans'">
        孤立 {{ links.totals.orphans }}
      </button>
      <button type="button" data-testid="links-tab-outgoing" @click="tab = 'outgoing'">出链</button>
      <button type="button" data-testid="links-tab-tags" @click="tab = 'tags'">标签</button>
      <button type="button" data-testid="links-tab-properties" @click="tab = 'properties'">属性</button>
      <button type="button" data-testid="links-tab-unlinked" @click="tab = 'unlinked'">未提及</button>
    </nav>

    <p v-if="links.error" class="kp-links__error" data-testid="links-error">{{ links.error }}</p>
    <p v-if="actionError" class="kp-links__error" data-testid="links-action-error">{{ actionError }}</p>

    <section v-if="tab === 'backlinks'" data-testid="links-backlinks">
      <p v-if="!links.activeRelPath" class="kp-links__hint" data-testid="links-no-note">
        打开一篇笔记即可查看它的反链
      </p>
      <BacklinkPanel v-else :groups="links.backlinks" @open="emit('open', $event)" />
    </section>

    <section v-else-if="tab === 'dangling'" data-testid="links-dangling">
      <p v-if="links.dangling.length === 0" class="kp-links__hint">没有悬空链接</p>
      <ul>
        <li v-for="d in links.dangling" :key="d.targetRef" data-testid="dangling-item">
          <button type="button" data-testid="dangling-create" :title="`创建悬空目标：${d.targetRef}`" @click="emit('create', d.targetRef)">{{ d.targetRef }}</button>
          —— 被 {{ d.refCount }} 处引用（{{ d.sourceCount }} 篇）
        </li>
      </ul>
    </section>

    <section v-else-if="tab === 'ambiguous'" data-testid="links-ambiguous">
      <p v-if="links.ambiguous.length === 0" class="kp-links__hint">没有歧义链接</p>
      <ul>
        <li v-for="a in links.ambiguous" :key="a.targetRef + (a.candidates[0] ?? '')" data-testid="ambiguous-item">
          <strong>{{ a.targetRef }}</strong> —— {{ a.refCount }} 处引用，{{ a.candidates.length }} 个候选
          <span class="kp-links__candidates">候选：{{ a.candidates.join(' / ') }}</span>
          <p class="kp-links__hint" data-testid="ambiguous-group-hint">
            同一组内每条链接需分别指定目标：只改写你确认的那一条，其余保持不变。
          </p>
          <ul class="kp-links__ambiguous-links">
            <li
              v-for="(id, index) in a.linkIds"
              :key="id"
              data-testid="ambiguous-link-row"
              :data-link-id="id"
            >
              <span class="kp-links__ambiguous-index">第 {{ index + 1 }} 条（#{{ id }}）</span>
              <select
                v-model="chose[id]"
                data-testid="ambiguous-choose"
                :aria-label="`第 ${index + 1} 条链接的目标`"
              >
                <option value="">选择目标…</option>
                <option v-for="c in a.candidates" :key="c" :value="c">{{ c }}</option>
              </select>
              <button
                type="button"
                :disabled="!chose[id] || resolvingId === id"
                data-testid="ambiguous-resolve"
                @click="resolveOne(id)"
              >
                指定为该目标（仅这一条）
              </button>
            </li>
          </ul>
          <p v-if="a.linkIds.length === 0" class="kp-links__hint" data-testid="ambiguous-no-ids">
            暂无具体链接 id（索引可能尚未就绪），请刷新后重试。
          </p>
        </li>
      </ul>
    </section>

    <section v-else-if="tab === 'orphans'" data-testid="links-orphans">
      <p v-if="links.orphans.length === 0" class="kp-links__hint">没有被孤立的笔记</p>
      <ul>
        <li v-for="o in links.orphans" :key="o" data-testid="orphan-item">
          <button type="button" @click="emit('open', { relPath: o, line: 1 })">{{ o }}</button>
        </li>
      </ul>
    </section>

    <section v-else-if="tab === 'outgoing'" data-testid="links-outgoing">
      <NoteContextPanel :active-rel-path="activeRelPath ?? null" tab="outgoing" @open="emit('open', $event)" />
    </section>
    <section v-else-if="tab === 'tags'" data-testid="links-note-tags">
      <NoteContextPanel :active-rel-path="activeRelPath ?? null" tab="tags" />
    </section>
    <section v-else-if="tab === 'properties'" data-testid="links-properties">
      <NoteContextPanel :active-rel-path="activeRelPath ?? null" tab="properties" />
    </section>
    <section v-else data-testid="links-unlinked">
      <UnlinkedMentionsPanel :active-rel-path="activeRelPath ?? null" @converted="links.refresh()" />
    </section>

    <details class="kp-links__rewrite">
      <summary>批量改写链接…</summary>
      <!-- 改名统一走文件树入口（RenameRewriteDialog）；这里只做纯批量链接改写 -->
      <RewriteConfirmDialog />
    </details>

    <details class="kp-links__rewrite" data-testid="link-format-section">
      <summary>链接格式批量转换…</summary>
      <LinkFormatDialog />
    </details>
  </aside>
</template>

<style scoped>
.kp-links { border-left: 1px solid var(--kp-border, #ddd); display: flex; flex-direction: column; gap: 8px; overflow: auto; padding: 8px; width: 320px; }
.kp-links__tabs { display: flex; flex-wrap: wrap; gap: 4px; }
.kp-links__error { color: #b00020; }
.kp-links__hint { color: #888; }
.kp-links__rewrite { margin-top: auto; }
.kp-links__ambiguous-links { list-style: none; margin: 4px 0 0; padding: 0 0 0 8px; display: flex; flex-direction: column; gap: 4px; }
.kp-links__ambiguous-links li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.kp-links__ambiguous-index { color: #666; font-size: 12px; }
</style>
