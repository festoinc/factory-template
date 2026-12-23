#!/usr/bin/env bash
# Installation-specific emergency stop launcher. Replace this placeholder when
# the installer publishes ~/factory-stop.sh (or .factory/emergency-stop.sh).
set -euo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/factory-home-path" ]]; then
  FACTORY_HOME="$(cat "${SCRIPT_DIR}/factory-home-path")"
fi
if [[ -z "${FACTORY_HOME:-}" || ! -f "${FACTORY_HOME}/stop.sh" ]]; then
  printf '[emergency-stop] ERROR cannot resolve the original factory home; set FACTORY_HOME or regenerate this launcher\n' >&2
  exit 1
fi
exec bash "${FACTORY_HOME}/stop.sh" "$@"
