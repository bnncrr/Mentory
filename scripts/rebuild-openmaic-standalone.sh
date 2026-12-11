#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
revision=2da5a456e4f0330fe0963fbd0da22869c6fb9870
vendor="$repo/public/vendor/openmaic-standalone"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

git -C "$repo/.upstream/OpenMAIC" archive "$revision" | tar -x -C "$scratch"
patch --directory="$scratch" -p1 < "$vendor/restore.patch"
cd "$scratch"
if [[ -n ${OPENMAIC_NODE_MODULES:-} ]]; then
  ln -s "$OPENMAIC_NODE_MODULES" node_modules
else
  pnpm install --frozen-lockfile
fi
node scripts/build-standalone-player.mjs
for asset in player.min.js player.min.css; do
  rebuilt="public/vendor/standalone-player/$asset"
  if [[ ${1:-} == --write ]]; then
    cp "$rebuilt" "$vendor/$asset"
  else
    cmp "$rebuilt" "$vendor/$asset"
  fi
  sha256sum "$vendor/$asset"
done
