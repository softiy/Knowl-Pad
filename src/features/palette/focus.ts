// FR-PALETTE-08：当前焦点区判定（纯函数，供 WorkspaceLayout 在打开面板时调用）。
import type { PaletteFocus } from './registry';

export function detectPaletteFocus(active: Element | null, graphVisible: boolean): PaletteFocus {
  if (graphVisible) return 'graph';
  if (active?.closest('.file-tree')) return 'filetree';
  if (active?.closest('.kp-workspace__main')) return 'editor';
  return 'other';
}
