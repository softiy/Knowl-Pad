export { COMMANDS, disabledReason, isEnabled, EDITOR_REASON, EDITOR_FOCUS_REASON, VAULT_REASON } from './registry';
export type { PaletteActions, PaletteCommand, PaletteContext, PaletteGroup, PaletteFocus } from './registry';
export { detectPaletteFocus } from './focus';
export { createCommandIndex, searchCommands, PAGE_SIZE } from './search';
export { usePaletteStore } from './store';
export { registerPaletteShortcut } from './shortcut';
export { default as CommandPalette } from './components/CommandPalette.vue';
