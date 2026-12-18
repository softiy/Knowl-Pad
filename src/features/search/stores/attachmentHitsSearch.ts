import { ref } from 'vue';
import { attachmentSearchByName, type AttachmentUnreferencedItem } from '@core/ipc/attachCommands';
import { asKpError } from '@core/ipc/errors';
import { createLatestGuard } from '../logic';

/** FR-ATTACH-12：附件文件名命中的独立状态机（避免 search store 超过 CODE-11 的 200 SLOC 预警线）。 */
export function createAttachmentHitsSearch() {
  const attachmentHits = ref<AttachmentUnreferencedItem[]>([]);
  const guard = createLatestGuard();
  async function searchAttachmentHits(raw: string): Promise<void> {
    const q = raw.trim(); const id = guard.next();
    if (!q) { attachmentHits.value = []; return; }
    try {
      const hits = await attachmentSearchByName(q);
      if (guard.isCurrent(id)) attachmentHits.value = hits;
    } catch (err) {
      if (guard.isCurrent(id)) attachmentHits.value = [];
      console.warn('附件文件名搜索失败', asKpError(err).message);
    }
  }
  return { attachmentHits, searchAttachmentHits };
}
