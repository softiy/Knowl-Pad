<script setup lang="ts">
import { computed, watch } from 'vue';
import { useRenameRewriteStore } from '../stores/renameRewrite';
import { useFileOpsStore } from '../stores/fileOps';

/**
 * 文件树改名/移动的**链接改写确认对话框**（P0-04；FR-FILE-20/22/25/28；SC-06）。
 *
 * 入口：`fileOps` 把笔记/文件夹的 rename/move 分流到 `renameRewrite` store（附件仍走原命令）；
 * 本组件只做展示与触发：打开即自动只读预览（N 文件 M 处 / skipped），确认才执行，
 * 执行成功后编辑器与文件树跟随，并提供回滚（反向跟随 + 恢复旧路径）。
 * 预览失败（目标已存在 / 越界 / 读写失败等）与回滚失败都在对话框内可见（R-15）。
 */
const rw = useRenameRewriteStore();
const ops = useFileOpsStore();
const session = computed(() => rw.session);
const busy = computed(() => {
  const phase = session.value?.phase;
  return phase === 'previewing' || phase === 'applying' || phase === 'rollingBack';
});
const actionWord = computed(() => (session.value?.kind === 'move' ? '移动' : '重命名'));
const title = computed(() => {
  const current = session.value;
  if (!current) return '';
  return `${actionWord.value}${current.isDir ? '文件夹' : '笔记'}`;
});
const closeLabel = computed(() => {
  const phase = session.value?.phase;
  return phase === 'ready' || phase === 'previewing' ? '取消' : '关闭';
});

// 成功 / 回滚后给一条全局提示（与既有文件操作的成功提示同源：ops.notice）。
watch(
  () => rw.session?.phase,
  (phase, previous) => {
    const current = rw.session;
    if (!current) return;
    if (phase === 'applied' && previous === 'applying') {
      ops.setNotice(current.kind === 'move' ? `已移动到 ${current.to}` : `已重命名为 ${current.to}`);
    } else if (phase === 'rolledBack' && previous !== 'rolledBack') {
      ops.setNotice(`已回滚：${current.to} → ${current.from}`);
    }
  },
);
</script>

<template>
  <div
    v-if="session"
    class="kp-rename"
    data-testid="rename-rewrite-dialog"
    role="dialog"
    aria-modal="true"
    :aria-label="title"
  >
    <div class="kp-rename__panel">
      <h3 class="kp-rename__title">{{ title }}</h3>
      <p class="kp-rename__target" data-testid="rename-rewrite-target">
        <code>{{ session.from }}</code> → <code>{{ session.to }}</code>
      </p>
      <p class="kp-rename__hint">
        先只读预览将改写的链接；确认后{{ actionWord }}与链接改写为同一次可回滚操作（执行前自动备份）。
      </p>

      <p v-if="session.phase === 'previewing'" role="status" data-testid="rename-rewrite-previewing">
        正在预览链接改写…
      </p>
      <p v-if="session.phase === 'applying'" role="status" data-testid="rename-rewrite-busy">正在执行{{ actionWord }}与链接改写…</p>
      <p v-if="session.phase === 'rollingBack'" role="status" data-testid="rename-rewrite-busy">正在回滚…</p>

      <template v-if="session.preview">
        <p class="kp-rename__summary" data-testid="rename-rewrite-summary">
          将修改 {{ session.preview.fileCount }} 个文件中的 {{ session.preview.spanCount }} 处链接
        </p>
        <p v-if="session.preview.spanCount === 0" class="kp-rename__hint" data-testid="rename-rewrite-no-links">
          没有链接需要改写，仍会完成{{ actionWord }}。
        </p>
        <ul v-if="session.preview.edits.length" class="kp-rename__edits" data-testid="rename-rewrite-edits">
          <li v-for="e in session.preview.edits" :key="e.relPath">{{ e.relPath }}（{{ e.hits }} 处）</li>
        </ul>
        <div
          v-if="session.preview.skipped.length"
          class="kp-rename__warn"
          data-testid="rename-rewrite-skipped"
        >
          <p>有 {{ session.preview.skipped.length }} 个文件<strong>不会被处理</strong>：</p>
          <ul>
            <li v-for="(skipped, i) in session.preview.skipped" :key="i">{{ skipped }}</li>
          </ul>
          <p>它们里面指向旧名的引用会保持原样，执行后会变成悬空引用。</p>
        </div>
      </template>

      <p v-if="session.error" class="kp-rename__error" data-testid="rename-rewrite-error">
        {{ session.error }}
      </p>
      <p
        v-if="session.rollbackError"
        class="kp-rename__error"
        data-testid="rename-rewrite-rollback-error"
      >
        回滚失败：{{ session.rollbackError }}（文件可能停在中间状态；备份仍保留在 .knowlpad/backup）
      </p>

      <p
        v-if="session.phase === 'applied' || session.phase === 'rollingBack'"
        class="kp-rename__done"
        data-testid="rename-rewrite-applied"
      >
        已{{ actionWord }}为「{{ session.to }}」，改写 {{ session.result?.fileCount ?? 0 }} 个文件 /
        {{ session.result?.spanCount ?? 0 }} 处链接。
      </p>
      <p
        v-if="session.phase === 'rolledBack'"
        class="kp-rename__done"
        data-testid="rename-rewrite-rolled-back"
      >
        已回滚：链接与文件已恢复为「{{ session.from }}」。
      </p>

      <div class="kp-rename__actions">
        <button
          v-if="session.phase === 'ready'"
          type="button"
          data-testid="rename-rewrite-apply"
          :disabled="busy"
          @click="void rw.apply()"
        >
          确认并执行
        </button>
        <button
          v-if="session.phase === 'failed'"
          type="button"
          data-testid="rename-rewrite-retry"
          @click="rw.retryPreview()"
        >
          重新预览
        </button>
        <button
          v-if="session.phase === 'applied' || session.phase === 'rollingBack'"
          type="button"
          data-testid="rename-rewrite-rollback"
          :disabled="busy"
          @click="void rw.rollback()"
        >
          回滚
        </button>
        <button
          type="button"
          data-testid="rename-rewrite-cancel"
          :disabled="session.phase === 'applying' || session.phase === 'rollingBack'"
          @click="rw.cancel()"
        >
          {{ closeLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kp-rename { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgb(0 0 0 / 25%); z-index: 210; }
.kp-rename__panel { min-width: 340px; max-width: 520px; max-height: 80vh; overflow: auto; padding: 16px; background: #fff; border-radius: 6px; box-shadow: 0 8px 24px rgb(0 0 0 / 20%); font-size: 13px; }
.kp-rename__title { margin: 0 0 8px; font-size: 15px; }
.kp-rename__target { margin: 0 0 6px; word-break: break-all; }
.kp-rename__hint { margin: 0 0 6px; color: #666; }
.kp-rename__summary { margin: 8px 0 4px; font-weight: 600; }
.kp-rename__edits { margin: 4px 0; padding-left: 18px; color: #444; }
.kp-rename__warn { margin-top: 8px; padding: 8px; background: #fff7e6; border: 1px solid #ffd591; }
.kp-rename__warn p { margin: 0 0 4px; }
.kp-rename__error { margin: 8px 0 0; color: #b00020; }
.kp-rename__done { margin: 8px 0 0; color: #1b5e20; }
.kp-rename__actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
</style>
