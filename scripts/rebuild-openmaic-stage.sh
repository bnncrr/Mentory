#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
revision=2da5a456e4f0330fe0963fbd0da22869c6fb9870
vendor="$repo/public/vendor/openmaic-stage"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/source" "$scratch/output"
git -C "$repo/.upstream/OpenMAIC" archive "$revision" | tar -x -C "$scratch/source"
git -C "$scratch/source" apply --include=lib/standalone-player/scenes/PblScene.tsx \
  "$repo/public/vendor/openmaic-standalone/restore.patch"
if [[ -n ${OPENMAIC_NODE_MODULES:-} ]]; then
  ln -s "$OPENMAIC_NODE_MODULES" "$scratch/source/node_modules"
else
  (cd "$scratch/source"; pnpm install --frozen-lockfile)
fi
node "$repo/scripts/openmaic-stage/build.mjs" "$scratch/source" "$scratch/output"
cd "$scratch/output"
sha256sum LICENSE stage-theme.css stage.css stage.css.LEGAL.txt stage.js stage.js.LEGAL.txt > SHA256SUMS
if [[ ${1:-} == --write ]]; then
  cp LICENSE stage-theme.css stage.css stage.css.LEGAL.txt stage.js stage.js.LEGAL.txt SHA256SUMS "$vendor/"
else
  cmp SHA256SUMS "$vendor/SHA256SUMS"
  (cd "$vendor"; sha256sum -c SHA256SUMS)
fi
