#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PLAN_ONLY=0
for arg in "$@"; do
  if [[ "$arg" == "--plan" ]]; then
    PLAN_ONLY=1
  fi
done

log() {
  printf '[install] %s\n' "$*"
}

die() {
  printf '[install] ERROR %s\n' "$*" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || die "node is required (Node.js >= 20)"
node -e 'const major = Number(process.versions.node.split(".")[0]); if (!Number.isFinite(major) || major < 20) process.exit(1);' \
  || die "Node.js >= 20 is required (found $(node --version 2>/dev/null || echo unknown))"

INSTALL_DIR="${SCRIPT_DIR}/tools/install"
[[ -f "${INSTALL_DIR}/package.json" && -f "${INSTALL_DIR}/package-lock.json" ]] \
  || die "installer package files are missing under ${INSTALL_DIR}"

installer_deps_ready() {
  [[ -d "${INSTALL_DIR}/node_modules/yaml" ]] \
    && [[ -f "${INSTALL_DIR}/node_modules/.package-lock.json" ]] \
    && [[ ! "${INSTALL_DIR}/package.json" -nt "${INSTALL_DIR}/node_modules/.package-lock.json" ]] \
    && [[ ! "${INSTALL_DIR}/package-lock.json" -nt "${INSTALL_DIR}/node_modules/.package-lock.json" ]]
}

if [[ "${PLAN_ONLY}" == "1" ]]; then
  if [[ ! -d "${INSTALL_DIR}/node_modules/yaml" || ! -f "${INSTALL_DIR}/node_modules/.package-lock.json" ]]; then
    die "installer dependencies are missing; install.sh --plan never installs dependencies"
  fi
  exec node "${INSTALL_DIR}/install.mjs" "$@"
fi

command -v npm >/dev/null 2>&1 || die "npm is required"
command -v docker >/dev/null 2>&1 || die "docker is required"
docker info >/dev/null 2>&1 || die "Docker daemon is not reachable"

if ! installer_deps_ready; then
  log "Installing installer dependencies (npm ci)"
  (cd "${INSTALL_DIR}" && npm ci --no-audit --no-fund)
fi

# First run from a fresh factory source checkout: relocate everything except
# .factory/, .git/, and the manager AGENTS.md into .factory/ so the project root
# becomes a clean project directory, then drop the factory clone's git metadata.
if [[ ! -f "${SCRIPT_DIR}/.factory-home" ]]; then
  FACTORY_DIR="${SCRIPT_DIR}/.factory"
  if [[ -e "${FACTORY_DIR}" ]]; then
    die "${FACTORY_DIR} already exists without a .factory-home marker; refusing to relocate into it"
  fi

  # Validate while the original inputs and Git metadata are still in place.
  node "${INSTALL_DIR}/install.mjs" "$@"
  # Capture the release identifier/commit and managed-source digest before the
  # first run detaches the source checkout from Git metadata.
  if [[ -f "${INSTALL_DIR}/source.mjs" ]]; then
    SOURCE_CAPTURE="$(node "${INSTALL_DIR}/source.mjs" capture "${SCRIPT_DIR}" 2>/dev/null || true)"
    if [[ -n "${SOURCE_CAPTURE}" ]]; then
      export FACTORY_SOURCE_CAPTURE="${SOURCE_CAPTURE}"
    fi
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

cd "${ROOT_DIR}"
exec node "${INSTALL_DIR}/install.mjs" "$@"
