#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CHECK_INSTALL_DIR="${SCRIPT_DIR}/tools/install"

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

docker info >/dev/null 2>&1 || die "Docker daemon is not reachable"

[[ -f "${CHECK_INSTALL_DIR}/package.json" && -f "${CHECK_INSTALL_DIR}/package-lock.json" ]] \
  || die "installer package files are missing under ${CHECK_INSTALL_DIR}"

# First run from a fresh factory source checkout: relocate everything except
# .factory/, .git/, and the manager AGENTS.md into .factory/ so the project root
# becomes a clean project directory, then drop the factory clone's git metadata.
if [[ ! -f "${SCRIPT_DIR}/.factory-home" ]]; then
  FACTORY_DIR="${SCRIPT_DIR}/.factory"
  if [[ -e "${FACTORY_DIR}" ]]; then
    die "${FACTORY_DIR} already exists without a .factory-home marker; refusing to relocate into it"
  fi

  log "Relocating factory files into ${FACTORY_DIR} and detaching factory git metadata"
  mkdir -p "${FACTORY_DIR}"
  shopt -s dotglob nullglob
  for entry in "${SCRIPT_DIR}"/*; do
    base="${entry##*/}"
    case "${base}" in
      .factory|.git|AGENTS.md) continue ;;
    esac
    mv -- "${entry}" "${FACTORY_DIR}/${base}"
  done
  shopt -u dotglob nullglob
  touch "${FACTORY_DIR}/.factory-home"
  rm -rf "${SCRIPT_DIR}/.git"

  exec bash "${FACTORY_DIR}/install.sh" "$@"
fi

ROOT_DIR="${SCRIPT_DIR}"
INSTALL_DIR="${ROOT_DIR}/tools/install"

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
