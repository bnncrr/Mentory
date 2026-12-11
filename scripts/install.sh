#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' '需要 Node.js 24 或更新版本；请安装 Node 24 后重新运行 ./scripts/install.sh。'
  exit 1
fi
if [ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 24 ]; then
  printf '%s\n' '需要 Node.js 24 或更新版本；请安装 Node 24 后重新运行 ./scripts/install.sh。'
  exit 1
fi
exec node scripts/install.mjs "$@"
