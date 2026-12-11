#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

name=sherpa-onnx-vits-zh-ll
mkdir -p models
if [[ -s "models/$name/model.onnx" ]]; then
  du -sh "models/$name"
  exit 0
fi

staging=$(mktemp -d models/.download.XXXXXX)
trap 'rm -rf -- "$staging"' EXIT
curl --fail --show-error --silent --location --connect-timeout 20 --max-time 600 \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$name.tar.bz2" \
  --output "$staging/model.tar.bz2"
tar -xjf "$staging/model.tar.bz2" -C "$staging"
for file in model.onnx tokens.txt lexicon.txt date.fst phone.fst number.fst; do
  test -s "$staging/$name/$file"
done
mv -T -- "$staging/$name" "models/$name"
du -sh "models/$name"
