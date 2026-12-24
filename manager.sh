#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

die() {
  printf '[manager] ERROR %s\n' "$*" >&2
  exit 2
}

if [[ ! -f "${SCRIPT_DIR}/.factory-home" ]]; then
  die "manager.sh must run from an installed factory home (missing .factory-home) at ${SCRIPT_DIR}"
fi
if [[ ! -f "${SCRIPT_DIR}/tools/install/manager.mjs" ]]; then
  die "manager.sh entry point is missing under ${SCRIPT_DIR}/tools/install"
fi
if [[ ! -d "${SCRIPT_DIR}/tools/install/node_modules/yaml" ]]; then
  die "installer dependencies are missing; run .factory/install.sh to restore them"
fi
command -v node >/dev/null 2>&1 || die "node is required"
node -e 'const major = Number(process.versions.node.split(".")[0]); if (!Number.isFinite(major) || major < 20) process.exit(1);' \
  || die "Node.js >= 20 is required"

export FACTORY_HOME="${SCRIPT_DIR}"
exec node "${SCRIPT_DIR}/tools/install/manager.mjs" "$@"
