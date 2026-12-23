#!/usr/bin/env bash
set -uo pipefail

log() {
  printf '[stop] %s\n' "$*"
}

err() {
  printf '[stop] ERROR %s\n' "$*" >&2
}

if ! command -v docker >/dev/null 2>&1; then
  err "docker CLI is not available; cannot stop managed containers."
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  err "Docker daemon is not reachable; cannot stop managed containers."
  exit 1
fi

FOUND_COUNT=0
STOPPED_COUNT=0
ALREADY_STOPPED_COUNT=0
FAILED_COUNT=0
LIST_ERRORS=0

list_managed_ids() {
  local role="$1"
  docker ps -aq \
    --filter 'label=factory.managed=true' \
    --filter "label=factory.role=${role}" \
    --no-trunc
}

stop_managed_role() {
  local role="$1"
  local ids id info name running stop_output

  if ! ids="$(list_managed_ids "$role")"; then
    err "Failed to list managed containers with role=${role}."
    LIST_ERRORS=$((LIST_ERRORS + 1))
    return
  fi

  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    FOUND_COUNT=$((FOUND_COUNT + 1))

    if ! info="$(docker inspect --format '{{.Name}}{{"\t"}}{{.State.Running}}' "$id" 2>&1)"; then
      info="${info//$'\n'/ }"
      err "Failed to inspect container ${id}: ${info}"
      FAILED_COUNT=$((FAILED_COUNT + 1))
      continue
    fi

    name="${info%%$'\t'*}"
    running="${info#*$'\t'}"
    name="${name#/}"

    if [[ "$running" != "true" ]]; then
      log "${name}: already stopped"
      ALREADY_STOPPED_COUNT=$((ALREADY_STOPPED_COUNT + 1))
      continue
    fi

    if stop_output="$(docker stop --time 30 "$id" 2>&1)"; then
      log "${name}: stopped"
      STOPPED_COUNT=$((STOPPED_COUNT + 1))
    else
      stop_output="${stop_output//$'\n'/ }"
      err "${name}: failed (${stop_output:-docker stop exited non-zero})"
      FAILED_COUNT=$((FAILED_COUNT + 1))
    fi
  done <<< "$ids"
}

# Stop nginx first so no new requests are routed, then UI, member workers, and finally dedicated engines.
stop_managed_role "nginx"
stop_managed_role "ui"
stop_managed_role "member"
stop_managed_role "docker"

if [[ "$FOUND_COUNT" -eq 0 && "$LIST_ERRORS" -eq 0 ]]; then
  log "No managed factory containers found."
fi
log "Summary: ${STOPPED_COUNT} stopped, ${ALREADY_STOPPED_COUNT} already stopped, ${FAILED_COUNT} failed"

if [[ "$FAILED_COUNT" -gt 0 || "$LIST_ERRORS" -gt 0 ]]; then
  exit 1
fi
exit 0
