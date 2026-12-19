# Phase 4 — Stop Script

Status: done (implemented and committed in `ecc27c2`)
Scope: `stop.sh` at repo root. Stop only — no remove/purge commands.

## Goal

Stop every container created by the factory install (all member containers + nginx)
while leaving persistent data on disk untouched. Re-running `install.sh` afterwards
must resume from the same state (same `/data` SQLite + Pi sessions, same workspaces).

## Behavior

- Finds managed containers using Docker labels set by Phase 3:
  `factory.managed=true` (members and nginx), with `factory.role=member|nginx` and
  `factory.route=<route>`.
- Stops running managed containers gracefully with `docker stop --time 30`:
  1. nginx first (`factory.role=nginx`) so no new requests are routed,
  2. then all member containers.
- Containers are **stopped, not removed**. No `docker rm`, no volume removal, no
  `docker system prune`, no deleting files under `.factory/`.
- Preserved:
  - `.factory/members/<route>/workspace/`
  - `.factory/members/<route>/data/` (SQLite, Pi agent/session state, git/SSH keys,
    Playwright browser cache)
  - `.factory/nginx/members.conf`, `members-map.yaml`, `.env`, `global_config.yaml`
  - Docker containers themselves (exited) and the `factory-net` network.
- Already-stopped managed containers are reported as already stopped and left alone.
- No managed containers found → success message, exit 0 (idempotent).
- Graceful shutdown relies on the Phase 1 container handling `SIGTERM` (aborts an active
  Pi run and marks it `interrupted`, closes SQLite). Docker sends SIGKILL if the
  container does not stop within the timeout.
- Unrelated Docker containers are never touched.
- If stopping one container fails, continue stopping the rest, report the failure(s),
  and exit non-zero. If Docker is unreachable, print a clear error and exit non-zero.

## Script contract

- Entry point: `stop.sh` at repo root, executable, bash + `docker` CLI only (no Node,
  no YAML parsing needed).
- Uses Docker label filters (not a hardcoded list of names) to find managed containers.
- Prints each container's name and result (stopped / already stopped / failed), plus a
  short summary.
- Single factory instance per Docker host is assumed (fixed names `factory-nginx`,
  `factory-<route>`, network `factory-net`, port 9000), so stopping all
  `factory.managed=true` containers is correct for this host.

## Not in scope

- Removing containers, images, network, or data directories (no `down`/`purge`/`clean`).
- Stopping/starting an individual member.
- Starting again (that is `install.sh` / Phase 3 reconcile).

## Acceptance tests

1. After a successful Phase 3 install, `./stop.sh` stops nginx first and then all member
   containers; all managed containers are in `exited` state.
2. Files under `.factory/members/*/workspace`, `.factory/members/*/data`, nginx config,
   and `members-map.yaml` still exist with contents unchanged after stop.
3. Unrelated containers running on the host remain running.
4. Running `./stop.sh` a second time exits 0 and reports nothing running / already
   stopped.
5. `./install.sh` after stop starts the existing containers (unchanged config is not
   recreated), health checks pass, and previous workspace/data state is still present.
6. Running `./stop.sh` with no factory containers, or with Docker unavailable, produces
   the expected success/clear-error behavior and exit code.
