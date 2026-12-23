#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${FACTORY_HOME:-}" ]]; then
  ROOT_DIR="${FACTORY_HOME}"
elif [[ -f "${SCRIPT_DIR}/.factory-home" ]]; then
  ROOT_DIR="${SCRIPT_DIR}"
else
  printf '[delete] ERROR refusing to run: not an installed factory home (missing .factory-home)\n' >&2
  exit 1
fi

if [[ ! -f "${ROOT_DIR}/.factory-home" ]]; then
  printf '[delete] ERROR refusing to run: invalid factory home %s\n' "${ROOT_DIR}" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  printf '[delete] ERROR node is required\n' >&2
  exit 1
fi
if [[ ! -f "${ROOT_DIR}/tools/install/script-ops.mjs" ]]; then
  printf '[delete] ERROR factory lifecycle helper is missing; reinstall or restore the factory home\n' >&2
  exit 1
fi
exec node "${ROOT_DIR}/tools/install/script-ops.mjs" delete "${ROOT_DIR}"
