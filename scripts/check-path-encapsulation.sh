#!/usr/bin/env bash
# 门禁 16 的直接入口（DEBT-39，2026-12-18 M6 批次 0：改由 TypeScript AST 扫描；此 wrapper 仅为兼容手工直调）。
# pnpm/CI 走 package.json -> node scripts/check-path-encapsulation.mjs，不经过 WSL。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "❌ 缺少 node，无法运行 AST 路径封装检查" >&2
  exit 2
fi
exec node "$SCRIPT_DIR/check-path-encapsulation.mjs" "$@"
