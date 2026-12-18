import { indexRebuild, indexStatus } from '@core/ipc/commands';
import type { PaletteActions } from '@features/palette';
import type { useWorkspaceStore } from './stores/workspace';

type WorkspaceStore = ReturnType<typeof useWorkspaceStore>;

/** 面板聚焦需要组件 ref（store 不持有 DOM），由布局组件注入。 */
export interface PaletteFocusPorts {
  quickOpen(): void;
  search(): void;
  tags(): void;
}

/**
 * 命令面板执行体（FR-PALETTE-01/03/07 与新增的布局命令）。
 *
 * 只做「命令 → 既有通路」的映射：不新增写路径（R-01 的同类约束），也不在这里做业务判断。
 * 保存类动作的失败语义由 workspace store 保证 7.5：`save` 失败会 throw，palette.execute
 * 捕获后**保持面板打开**并显示红字（此前 save 内部吞错 ⇒ 面板误以为成功而关闭）。
 */
export function createPaletteActions(workspace: WorkspaceStore, focus: PaletteFocusPorts): PaletteActions {
  return {
    newNote: () => workspace.newNote(),
    quickOpen: () => { workspace.quickOpen(); focus.quickOpen(); },
    search: () => { workspace.openSearch(); focus.search(); },
    tags: () => { workspace.openTags(); focus.tags(); },
    saveNote: () => workspace.saveNote(),
    saveAll: () => workspace.saveAll(),
    closeNote: () => workspace.closeNote(),
    toggleMode: () => workspace.toggleMode(),
    switchVault: () => workspace.switchVault(),
    refreshTree: () => workspace.refreshTree(),
    // FR-PALETTE-03 的收尾补齐（2026-12-16）：复用既有 index_rebuild(force=true) 通路，不新增写路径；
    // 重建完成事件会刷新状态栏，这里再刷新文件树以反映被外部改动/删除后的结构。
    // 未就绪（启动对账中/取消后）时拒绝，避免与后台全量索引交错；手动重建窗口的互斥由 DEBT-50 跟踪。
    reindex: async () => {
      const status = await indexStatus();
      if (!status.ready) throw new Error('索引尚未就绪（正在建立或重建），请稍候再试');
      await indexRebuild(true);
      await workspace.refreshTree();
    },
    toggleHidden: () => workspace.toggleHidden(),
    openSettings: () => workspace.openSettings(),
    toggleTheme: () => workspace.toggleTheme(),
    toggleSidebar: () => workspace.toggleSidebar(),
    toggleRightPanel: () => workspace.toggleRightDock(),
    openGraph: () => workspace.openGraph(),
  };
}
