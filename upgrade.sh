#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

die() {
  printf '[upgrade] ERROR %s\n' "$*" >&2
  exit "${2:-1}"
}

command -v node >/dev/null 2>&1 || die "node is required (Node.js >= 20)"
node -e 'const major = Number(process.versions.node.split(".")[0]); if (!Number.isFinite(major) || major < 20) process.exit(1);' \
  || die "Node.js >= 20 is required (found $(node --version 2>/dev/null || echo unknown))"

[[ -f "${SCRIPT_DIR}/release-manifest.json" ]] || die "release-manifest.json is missing from this release"
[[ -f "${SCRIPT_DIR}/tools/install/upgrade-cli.mjs" ]] || die "upgrade entry point is missing under tools/install"

exec node "${SCRIPT_DIR}/tools/install/upgrade-cli.mjs" "$@"
