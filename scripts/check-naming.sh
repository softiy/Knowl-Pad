#!/usr/bin/env bash
# DEBT-39 / D-67：命名门禁已改为 Node 的注释感知扫描；保留此入口给既有 shell 聚合门禁。
set -euo pipefail
exec node scripts/check-naming.mjs "$@"