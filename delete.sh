#!/usr/bin/env bash
set -uo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MEMBERS_DIR="${ROOT_DIR}/members"
NGINX_DIR="${ROOT_DIR}/nginx"
UI_DATA_DIR="${ROOT_DIR}/ui-data"
MEMBERS_MAP="${ROOT_DIR}/members-map.yaml"
NETWORK="factory-net"

log() {
  printf '[delete] %s\n' "$*"
}

err() {
  printf '[delete] ERROR %s\n' "$*" >&2
}

if [[ -z "${ROOT_DIR}" || "${ROOT_DIR}" == "/" ]]; then
  err "Refusing to run: invalid factory home."
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  err "docker CLI is not available; refusing to delete any files."
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  err "Docker daemon is not reachable; refusing to delete any files (containers may still be running)."
  exit 1
fi

is_no_such_container() {
  local text
  text="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
  [[ "$text" == *"no such container"* || "$text" == *"no such object"* || "$text" == *"no such id"* ]]
}

is_no_such_network() {
  local text
  text="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
  [[ "$text" == *"no such network"* || "$text" == *"not found"* ]]
}

STOPPED_COUNT=0
ALREADY_STOPPED_COUNT=0
STOP_FAILED_COUNT=0
STOP_LIST_ERRORS=0
STOP_FOUND_COUNT=0

REMOVED_COUNT=0
REMOVE_FAILED_COUNT=0
REMOVE_LIST_FAILED=0

NETWORK_STATUS="not checked"
NETWORK_FAILED=0
ROUTE_NETWORK_REMOVED=0
ROUTE_NETWORK_ABSENT=0
ROUTE_NETWORK_FAILED=0
ROUTE_NETWORK_LIST_FAILED=0

DELETE_FAILED=0
DELETED_PATHS=()

list_managed_ids_for_role() {
  local role="$1"
  docker ps -aq \
    --filter 'label=factory.managed=true' \
    --filter "label=factory.role=${role}" \
    --no-trunc
}

stop_managed_role() {
  local role="$1"
  local ids id info name running stop_output stop_status

  if ! ids="$(list_managed_ids_for_role "$role")"; then
    err "Failed to list managed containers with role=${role}."
    STOP_LIST_ERRORS=$((STOP_LIST_ERRORS + 1))
    return
  fi

  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    STOP_FOUND_COUNT=$((STOP_FOUND_COUNT + 1))

    if ! info="$(docker inspect --format '{{.Name}}{{"\t"}}{{.State.Running}}' "$id" 2>&1)"; then
      info="${info//$'\n'/ }"
      err "Failed to inspect container ${id}: ${info}"
      STOP_FAILED_COUNT=$((STOP_FAILED_COUNT + 1))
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

    stop_output="$(docker stop --time 30 "$id" 2>&1)"
    stop_status=$?
    if [[ "$stop_status" -eq 0 ]]; then
      log "${name}: stopped"
      STOPPED_COUNT=$((STOPPED_COUNT + 1))
    elif is_no_such_container "$stop_output"; then
      log "${name}: already absent"
      ALREADY_STOPPED_COUNT=$((ALREADY_STOPPED_COUNT + 1))
    else
      stop_output="${stop_output//$'\n'/ }"
      err "${name}: failed to stop (${stop_output:-docker stop exited ${stop_status}}); will still attempt removal"
      STOP_FAILED_COUNT=$((STOP_FAILED_COUNT + 1))
    fi
  done <<< "$ids"
}

# Stop nginx first so no new requests are routed, then UI, member workers, and finally dedicated engines.
stop_managed_role "nginx"
stop_managed_role "ui"
stop_managed_role "member"
stop_managed_role "docker"

# Remove every managed container, running or stopped, including anonymous volumes.
if ! MANAGED_IDS="$(docker ps -aq --filter 'label=factory.managed=true' --no-trunc)"; then
  err "Failed to list managed containers for removal; aborting before deleting data."
  REMOVE_LIST_FAILED=1
  MANAGED_IDS=""
fi

while IFS= read -r id; do
  [[ -n "$id" ]] || continue

  name="$(docker inspect --format '{{.Name}}' "$id" 2>/dev/null || true)"
  name="${name#/}"
  [[ -n "$name" ]] || name="$id"

  rm_output="$(docker rm -f -v "$id" 2>&1)"
  rm_status=$?
  if [[ "$rm_status" -eq 0 ]]; then
    log "${name}: removed"
    REMOVED_COUNT=$((REMOVED_COUNT + 1))
  elif is_no_such_container "$rm_output"; then
    log "${name}: already absent"
  else
    rm_output="${rm_output//$'\n'/ }"
    err "${name}: failed to remove (${rm_output:-docker rm exited ${rm_status}})"
    REMOVE_FAILED_COUNT=$((REMOVE_FAILED_COUNT + 1))
  fi
done <<< "$MANAGED_IDS"

if [[ "$REMOVE_LIST_FAILED" -gt 0 || "$REMOVE_FAILED_COUNT" -gt 0 ]]; then
  err "One or more managed containers could not be removed; aborting before deleting data."
  err "Summary: stopped=${STOPPED_COUNT} already_stopped=${ALREADY_STOPPED_COUNT} stop_failed=${STOP_FAILED_COUNT} removed=${REMOVED_COUNT} remove_failed=${REMOVE_FAILED_COUNT}"
  err "Preserved: factory files under ${ROOT_DIR}, project AGENTS.md, .env, global_config.yaml, instruction files, and all Docker images were left untouched."
  exit 1
fi

# Remove owned dedicated-engine route networks only. Never remove unrelated networks.
if ! ROUTE_NETWORK_IDS="$(docker network ls -q \
  --filter 'label=factory.managed=true' \
  --filter 'label=factory.role=docker-network' \
  --no-trunc)"; then
  err "Failed to list managed Docker route networks."
  ROUTE_NETWORK_LIST_FAILED=1
  ROUTE_NETWORK_IDS=""
fi

while IFS= read -r net_id; do
  [[ -n "$net_id" ]] || continue
  net_name="$(docker network inspect --format '{{.Name}}' "$net_id" 2>/dev/null || true)"
  [[ -n "$net_name" ]] || net_name="$net_id"
  route_output="$(docker network rm "$net_id" 2>&1)"
  route_status=$?
  if [[ "$route_status" -eq 0 ]]; then
    log "Docker route network ${net_name}: removed"
    ROUTE_NETWORK_REMOVED=$((ROUTE_NETWORK_REMOVED + 1))
  elif is_no_such_network "$route_output"; then
    log "Docker route network ${net_name}: not present (already clean)"
    ROUTE_NETWORK_ABSENT=$((ROUTE_NETWORK_ABSENT + 1))
  else
    route_output="${route_output//$'\n'/ }"
    err "Failed to remove Docker route network ${net_name}: ${route_output:-docker network rm exited ${route_status}}"
    ROUTE_NETWORK_FAILED=$((ROUTE_NETWORK_FAILED + 1))
  fi
done <<< "$ROUTE_NETWORK_IDS"

# Remove the factory network if present. Never force-remove unrelated containers.
network_output="$(docker network rm "$NETWORK" 2>&1)"
network_status=$?
if [[ "$network_status" -eq 0 ]]; then
  log "Docker network ${NETWORK}: removed"
  NETWORK_STATUS="removed"
elif is_no_such_network "$network_output"; then
  log "Docker network ${NETWORK}: not present (already clean)"
  NETWORK_STATUS="not present"
else
  network_output="${network_output//$'\n'/ }"
  err "Failed to remove Docker network ${NETWORK}: ${network_output:-docker network rm exited ${network_status}}"
  NETWORK_STATUS="failed"
  NETWORK_FAILED=1
fi

# Delete only the factory runtime state under the factory home (.factory).
delete_path() {
  local path="$1"
  if [[ -e "$path" || -L "$path" ]]; then
    if rm -rf -- "$path"; then
      log "Deleted: ${path}"
      DELETED_PATHS+=("$path")
    else
      err "Failed to delete ${path}"
      DELETE_FAILED=1
    fi
  else
    log "Not present (already clean): ${path}"
  fi
}

delete_path "$MEMBERS_DIR"
delete_path "$NGINX_DIR"
delete_path "$UI_DATA_DIR"
delete_path "$MEMBERS_MAP"

log "Summary:"
log "  Stopped containers: ${STOPPED_COUNT} (already stopped: ${ALREADY_STOPPED_COUNT}, stop failures: ${STOP_FAILED_COUNT}, found: ${STOP_FOUND_COUNT})"
log "  Removed containers: ${REMOVED_COUNT} (failures: ${REMOVE_FAILED_COUNT})"
log "  Docker network ${NETWORK}: ${NETWORK_STATUS}"
log "  Docker route networks: ${ROUTE_NETWORK_REMOVED} removed, ${ROUTE_NETWORK_ABSENT} already absent, ${ROUTE_NETWORK_FAILED} failed, ${ROUTE_NETWORK_LIST_FAILED} list failures"
if [[ "${#DELETED_PATHS[@]}" -gt 0 ]]; then
  log "  Deleted paths: ${DELETED_PATHS[*]}"
else
  log "  Deleted paths: none"
fi
log "  Preserved inputs/source: factory files/config/instructions under ${ROOT_DIR}, project root AGENTS.md, and Docker images"
log "  Preserved images: team-member:local, team-member:debian-full, factory-ui:local, nginx:1.27-alpine, docker:27.5.1-dind (and unrelated Docker resources)"

FAILURES=0
if [[ "$STOP_LIST_ERRORS" -gt 0 || "$NETWORK_FAILED" -gt 0 || "$ROUTE_NETWORK_FAILED" -gt 0 || "$ROUTE_NETWORK_LIST_FAILED" -gt 0 || "$DELETE_FAILED" -gt 0 ]]; then
  FAILURES=1
fi

if [[ "$STOP_FOUND_COUNT" -eq 0 && "$REMOVED_COUNT" -eq 0 && "$REMOVE_FAILED_COUNT" -eq 0 \
  && "$NETWORK_STATUS" == "not present" && "$ROUTE_NETWORK_REMOVED" -eq 0 && "$ROUTE_NETWORK_FAILED" -eq 0 && "$ROUTE_NETWORK_LIST_FAILED" -eq 0 \
  && "${#DELETED_PATHS[@]}" -eq 0 && "$DELETE_FAILED" -eq 0 ]]; then
  log "Nothing to remove; factory is already clean."
fi

if [[ "$FAILURES" -gt 0 ]]; then
  log "Delete completed with failures."
  exit 1
fi

log "Delete complete."
exit 0
