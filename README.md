# Local Agent Factory

Phase 1 provides the team-member container image under `docker/team-member/`.
Phase 3 adds the idempotent local installer.

## Install

Requirements: Docker (daemon reachable), Node.js >= 20, npm.

```bash
cp .env.example .env
cp global_config.example.yaml global_config.yaml
# edit .env, global_config.yaml, and the referenced instruction files
./install.sh
```

`install.sh` validates `.env` and `global_config.yaml`, builds `team-member:local`
locally from `docker/team-member`, reconciles one `factory-<route>` container per
member and `factory-nginx` on `factory-net`, regenerates `members-map.yaml` and
`.factory/nginx/members.conf` atomically, then verifies health and Bearer-token
pass-through through nginx at `http://127.0.0.1:9000`.

- `.env` must define non-empty `PROVIDER_API_KEY` and `MEMBER_API_TOKEN`.
- `global_config.yaml` requires global `provider` and at least one member.
  Member keys are route names matching `^[a-z0-9][a-z0-9-]*$`; `nginx` is reserved
  because it collides with the gateway container name.
- Supported member keys: `model`, `instruction_file`, `playwright`,
  `git_access`, `git_repo`, `git_ssh_key`, `git_ssh_key_file`.
  Unknown/extra top-level or member keys are rejected (typos fail fast).
- Relative paths (`instruction_file`, and `git_ssh_key_file` when not absolute)
  resolve against the repo root; instruction and key files must be regular files.
- Member runtime data lives under `.factory/members/<route>/{workspace,data}` and
  is preserved across reruns and container recreation. Existing unchanged
  containers are left running; changed config/image/instruction content recreates
  only the affected member, and members removed from the config have their stale
  managed container removed while their data directories are kept.
- An authenticated call uses `Authorization: Bearer $MEMBER_API_TOKEN` from
  `.env` (the installer never prints the token or provider key).

Install validation and reconciliation are idempotent. See Delete below for full
teardown.

## Stop

Run from the repo root:

```bash
./stop.sh
```

`stop.sh` finds managed containers by Docker labels (`factory.managed=true`, then
`factory.role=nginx` and `factory.role=member`) and stops running ones gracefully
with `docker stop --time 30`: nginx first so no new requests are routed, then all
members. It only stops containers; it never removes containers, images, volumes,
or the `factory-net` network, and never deletes `.factory/`, `members-map.yaml`,
`.env`, `global_config.yaml`, or instruction files. Already-stopped managed
containers are reported as already stopped and left alone; unrelated containers
are never touched.

The command is idempotent: with no managed containers it prints a clear message
and exits 0. If any container fails to stop, it continues with the rest, reports
the failure(s), and exits non-zero. If Docker is unavailable it prints a clear
error and exits non-zero. Re-running `./install.sh` after `./stop.sh` starts the
existing containers and preserves workspace and `/data` state.

## Delete

Run from the repo root to completely tear down the factory:

```bash
./delete.sh
```

`delete.sh` requires Docker to be reachable and fails non-zero without deleting
any files if it is not. It stops managed containers gracefully with
`docker stop --time 30` (nginx first, then members), then removes every container
labeled `factory.managed=true` with `docker rm -f -v` (including anonymous
volumes). If any managed container cannot be removed, it aborts before deleting
data and exits non-zero. It removes the `factory-net` network when present,
never force-removing unrelated containers; a network in use is reported as a
failure.

It then deletes only `.factory/` and `members-map.yaml` under the repo root,
which removes member workspaces and `/data` state (SQLite, Pi sessions, SSH keys,
Playwright cache, nginx generated config). It preserves `.env`,
`global_config.yaml`, instruction/role files, the rest of the repo, the
`team-member:local` and `nginx:1.27-alpine` images, and all unrelated Docker
containers, images, networks, and volumes. It never runs `docker system prune`
or touches paths outside the repo, and it prints a summary of stopped/removed
containers, network status, deleted paths, preserved inputs/images, and failures.

Delete is non-interactive and idempotent: it works from a running, stopped, or
partially deleted factory, and exits 0 with a clear already-clean message when
nothing is left. Re-running `./install.sh` afterwards recreates a fresh factory.
