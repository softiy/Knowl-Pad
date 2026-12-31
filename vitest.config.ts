import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@core': fileURLToPath(new URL('./src/core', import.meta.url)),
      '@features': fileURLToPath(new URL('./src/features', import.meta.url)),
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/unit/**/*.spec.ts', 'tests/unit/**/*.spec.mjs', 'tests/security/**/*.spec.ts', 'src/**/*.spec.ts'],
    exclude: ['tests/perf/**', 'tests/e2e/**', 'node_modules/**'],
    setupFiles: ['tests/unit/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,vue}'],
      reporter: ['text','json-summary'],
      thresholds: {
        'src/core/utils/**': { lines: 90, functions: 90, branches: 85, statements: 90 },
        // 2026-12-31（DEBT-21 收口）：core/ipc 已移出 exclude，但仍须目录级阈值防“被全局平均掩盖”。
        // 实测（行/函数/分支/语句）：core 92.59/82.38/90.50/92.59、ipc 87.70/66.36/97.25/87.70、
        // app 89.53/61.64/88.79/89.53、shared 96.45/90.00/71.11/96.45；按实测 −3 锁定，只许升不许降。
        'src/core/**': { lines: 89, functions: 79, branches: 87, statements: 89 },
        'src/core/ipc/**': { lines: 84, functions: 63, branches: 94, statements: 84 },
        'src/app/**': { lines: 86, functions: 58, branches: 85, statements: 86 },
        'src/shared/**': { lines: 93, functions: 87, branches: 68, statements: 93 },
        // DEBT-21：此前只有全局阈值，单模块可被平均值掩盖。
        'src/app/router/**': { lines: 65, functions: 45, branches: 45, statements: 65 },
        // features 层（应用主体，20 文件）实测 93.65/84.20/77.78 → 阈值按实测 −3 锁定，只许升不许降。
        'src/features/**': { lines: 90, functions: 74, branches: 81, statements: 90 },
        lines: 80, functions: 80, branches: 75, statements: 80,
      },
      // 审计 T-31：src/core/ipc/** 曾被排除 —— 它是全项目唯一的 invoke 出口，
      // 排除它等于让错误码映射与参数透传永远无人测量。现在纳入（tests/unit/ipc-layer.spec.ts 覆盖）。
      exclude: ['**/*.d.ts','src/main.ts','tests/**'],
    },
  },
});
