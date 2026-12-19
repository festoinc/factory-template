#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${ROOT_DIR}/tools/install"

log() {
  printf '[install] %s\n' "$*"
}

die() {
  printf '[install] ERROR %s\n' "$*" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || die "node is required (Node.js >= 20)"
command -v npm >/dev/null 2>&1 || die "npm is required"
command -v docker >/dev/null 2>&1 || die "docker is required"

node -e 'const major = Number(process.versions.node.split(".")[0]); if (!Number.isFinite(major) || major < 20) process.exit(1);' \
  || die "Node.js >= 20 is required (found $(node --version 2>/dev/null || echo unknown))"

[[ -f "${INSTALL_DIR}/package.json" && -f "${INSTALL_DIR}/package-lock.json" ]] \
  || die "installer package files are missing under ${INSTALL_DIR}"

cd "${INSTALL_DIR}"
if [[ ! -d node_modules/yaml ]] \
  || [[ ! -f node_modules/.package-lock.json ]] \
  || [[ package.json -nt node_modules/.package-lock.json ]] \
  || [[ package-lock.json -nt node_modules/.package-lock.json ]]; then
  log "Installing installer dependencies (npm ci)"
  npm ci --no-audit --no-fund
fi

cd "${ROOT_DIR}"
exec node "${INSTALL_DIR}/install.mjs" "$@"
