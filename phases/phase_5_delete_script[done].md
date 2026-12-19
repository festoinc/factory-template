# Phase 5 — Delete Script

Status: done (implemented and committed in `9d10f91`)
Scope: `delete.sh` at repo root. Full teardown: stop + remove all managed containers
and delete all factory runtime data.

## Goal

Completely remove a factory installation from the host: stop and remove every container
created by the install script (members + nginx), remove the factory network, and delete
all member data/workspaces and generated files. Re-running `install.sh` afterwards must
produce a clean, fresh factory.

## Behavior

Order of operations:

1. **Preconditions**: Docker daemon reachable. If not, fail without deleting any files
   (containers could still be running and writing).
2. **Stop managed containers** gracefully in the Phase 4 order:
   - nginx first (`factory.role=nginx`),
   - then members (`factory.role=member`),
   - using `docker stop --time 30`.
3. **Remove managed containers**: `docker rm -f` every container labeled
   `factory.managed=true` (running or stopped), plus `-v` to remove any anonymous
   volumes. Do not remove unrelated containers.
   - If any managed container cannot be removed, **do not delete data**; report the
     failure and exit non-zero.
4. **Remove network**: remove the `factory-net` Docker network if it exists
   (if it is in use by unrelated containers, report the failure and exit non-zero
   after cleaning what could be cleaned; do not force-remove unrelated containers).
5. **Delete data and generated files**:
   - `.factory/` — entire directory tree (members' `workspace/` and `data/` including
     SQLite state, Pi sessions, SSH keys, Playwright cache; nginx generated config).
   - `members-map.yaml` at repo root.
6. **Preserve** (not deleted):
   - user inputs: `.env`, `global_config.yaml`, role/instruction files and the rest of
     the repo
   - locally built Docker image `team-member:local` and the `nginx:1.27-alpine` image
     (not "data"; keeps reinstall fast). Removing images is out of scope.
   - unrelated Docker containers, images, networks, volumes.
7. Print a summary: stopped/removed containers, network removed, deleted paths, and
   preserved inputs/images. Exit 0 on full success.

### Safety / idempotency

- Only touches containers with label `factory.managed=true`, network `factory-net`, and
  paths `.factory/` and `members-map.yaml` under the repo root (resolve repo root from
  the script location; never touch arbitrary paths).
- No `docker system prune`, no global volume/image cleanup, no `rm` outside the repo.
- Safe to run when nothing exists: if no managed containers/network/dirs are found,
  print a clear message and exit 0.
- Works whether the factory is running, stopped (after `stop.sh`), or partially deleted.
- No interactive prompt (non-interactive script). Destructive by design; callers should
  intend to wipe the factory.
- On any container removal failure: leave data dirs intact and exit non-zero so the
  operator can fix and rerun.

## Script contract

- Entry point: `delete.sh` at repo root, executable, bash + `docker` CLI only (no Node,
  no YAML parsing required).
- Uses Docker label filters, never a hardcoded container list.
- Handles missing Docker CLI objects (no such container/network/path) as already clean.

## Acceptance tests

1. After a successful Phase 3 install, place files in a member's workspace and data
   dirs. Run `./delete.sh`:
   - all managed containers (nginx + members) are stopped and removed;
   - `factory-net` is removed;
   - `.factory/` and `members-map.yaml` no longer exist;
   - `.env`, `global_config.yaml`, instruction files, `team-member:local` image, and
     unrelated containers/images/networks remain untouched.
2. Running `./delete.sh` from the stopped state (after `./stop.sh`) works the same.
3. Second run with nothing left exits 0 with a clean message.
4. Docker unavailable → exits non-zero without deleting `.factory/` or
   `members-map.yaml`.
5. After delete, `./install.sh` creates fresh empty member workspaces/data dirs, builds
   the map/nginx config, and health checks pass.
6. A container removal failure (if simulatable) aborts before deleting data and exits
   non-zero.
