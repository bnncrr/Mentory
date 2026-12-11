#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.runtime/office"

office_uv="${MENTORY_LOCAL_UV:-uv}"
if ! command -v "$office_uv" >/dev/null; then
  printf '%s\n' '安装 Mentory 的 Office 创作依赖需要 uv。'
  exit 1
fi

office_root="$(pwd -P)"
canonical="$office_root/.venv"
backup="$office_root/.venv.install-backup"
if [[ -L "$canonical" || -L "$backup" ]]; then
  printf '%s\n' 'Office 环境目录不能使用符号链接。' >&2
  exit 1
fi
if [[ -e "$backup" && ! -e "$canonical" ]]; then
  mv -- "$backup" "$canonical"
fi
environment="$canonical"
stage=''
published=0
verify_office() {
  node --input-type=module -e 'import {verifyOffice} from "../../scripts/install-verify.mjs"; await verifyOffice("../..",process.argv[1]);' "$1"
}
finish() {
  local status=$?
  if (( status != 0 && published )); then
    mv -- "$canonical" "$stage/environment"
  fi
  if (( status != 0 )) && [[ -e "$backup" && ! -e "$canonical" ]]; then
    mv -- "$backup" "$canonical"
  fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! "$canonical/bin/python" -I -B -c 'import os, sys; raise SystemExit(not (sys.version_info[:2] == (3, 12) and os.path.realpath(sys.prefix) == sys.argv[1]))' "$canonical" >/dev/null 2>&1; then
  if [[ -e "$backup" ]]; then
    printf '%s\n' '检测到两份 Office 环境，请检查 .venv 和 .venv.install-backup。' >&2
    exit 1
  fi
  stage="$(mktemp -d "$office_root/.office-env.XXXXXX")"
  environment="$stage/environment"
  "$office_uv" venv --relocatable --python 3.12 "$environment"
fi
office_python="$environment/bin/python"
"$office_uv" pip sync --python "$office_python" --only-binary :all: --reinstall requirements.txt
"$office_python" -I -B - <<'PY'
import importlib.metadata
import json
from pathlib import Path
import sys
import sysconfig

prefix = Path(sys.prefix)
requirements = [
    line.strip().split("==", 1)
    for line in Path("requirements.txt").read_text(encoding="utf-8").splitlines()
    if line.strip()
]
versions = {name: importlib.metadata.version(name) for name, _ in requirements}
if any(versions[name] != version for name, version in requirements):
    raise SystemExit("Office 环境中的版本与锁定版本不一致。")
report = {
    "python": Path(sys.executable).relative_to(prefix).as_posix(),
    "pythonPackages": Path(sysconfig.get_path("purelib")).relative_to(prefix).as_posix(),
    "pythonDistributions": versions,
}
temporary = prefix / "mentory-office.json.new"
temporary.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
temporary.replace(prefix / "mentory-office.json")
PY
verify_office "$environment"
if [[ -n "$stage" ]]; then
  if [[ -e "$canonical" ]]; then mv -- "$canonical" "$backup"; fi
  mv -- "$environment" "$canonical"
  published=1
  verify_office "$canonical"
fi
if [[ -f "$backup/pyvenv.cfg" ]]; then rm -rf -- "$backup"; fi
printf '%s\n' 'Mentory 的 Office 创作环境已就绪。'
