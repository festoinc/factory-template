# Phase 3 — Install Script

Status: done (implemented and committed in `99224fc`)
Scope: `install.sh`, `tools/install/`, root examples/gitignore; no manager `AGENTS.md`
or flow logic yet.

## Goal

One idempotent install command that:

1. reads `.env` and `global_config.yaml` from the repo root,
2. builds the team-member image locally from `docker/team-member/Dockerfile`,
3. creates/starts one container per configured member with isolated workspace and data dirs,
4. generates `members-map.yaml` and nginx routing config,
5. starts/reloads one nginx container routing `/v1/<route>/...` to the right member,
6. health-checks every member through nginx and exits non-zero on failure.

Phase 2 (CI/CD image publishing) is dropped; the image is always built from the repo
Dockerfile. Only install is in scope — no `down`, `status`, or `update` subcommands.

## Inputs

### `.env` (repo root)

Contains exactly the shared secrets needed for setup:

```dotenv
PROVIDER_API_KEY=...
MEMBER_API_TOKEN=...
```

- `PROVIDER_API_KEY`: passed to every member container as `PROVIDER_API_KEY`.
- `MEMBER_API_TOKEN`: passed to every member container as `API_TOKEN`; the same token is
  used by the manager as `Authorization: Bearer <MEMBER_API_TOKEN>`.
- Both are required and must be non-empty. Missing `.env` or missing key → fail before
  starting anything.
- Never print these values to stdout/logs.

### `global_config.yaml` (repo root)

```yaml
provider: anthropic            # required, global provider id (PROVIDER for every member)
members:
  qa-member:                   # map key = route name (URL-safe: lowercase a-z, digits, '-')
    model: claude-sonnet-4-6   # required, per-member model id
    instruction_file: roles/qa.md   # required, path relative to repo root
    playwright: true           # optional, default false
    git_access: false          # optional, default false
    git_repo: git@github.com:org/repo.git   # optional
    git_ssh_key: |             # optional, raw PEM or base64 PEM content
      -----BEGIN ...
    git_ssh_key_file: secrets/id_key        # optional, host path, alternative to git_ssh_key
```

Rules:

- `provider` required/non-empty.
- `members` required, at least one entry.
- Member key is the **route name**, and must match `^[a-z0-9][a-z0-9-]*$`.
- `model` required/non-empty per member.
- `instruction_file` required per member; resolve relative paths against the repo root;
  must exist and be a regular file.
- `playwright` optional bool → `PLAYWRIGHT=1|0` (default `0`).
- Git fields optional: `git_access` bool (default false), `git_repo`, `git_ssh_key`,
  `git_ssh_key_file` (host path; validate exists if set; mounted read-only into the
  container and passed via `GIT_SSH_KEY_FILE`). Map to the Phase 1 env names:
  `GIT_ACCESS`, `GIT_REPO`, `GIT_SSH_KEY`, `GIT_SSH_KEY_FILE`.
- Missing/invalid required values or missing instruction file → fail fast with a clear
  error before building/starting containers.
- Unknown/extra keys may be rejected or ignored; document the choice in README.

## Derived names and files

| Thing | Value |
|---|---|
| Local image tag | `team-member:local` built from `docker/team-member` |
| Member container name | `factory-<route>` |
| Member workspace dir | `.factory/members/<route>/workspace` → `/workspace` |
| Member data dir | `.factory/members/<route>/data` → `/data` |
| Member instruction mount | `<instruction_file>` → `/var/ok.md` (read-only) |
| Member env `INSTRUCTION_FILE` | `/var/ok.md` (Phase 1 entrypoint copies it to `/data/pi-agent/AGENTS.md`) |
| Docker network | `factory-net` |
| Nginx container | `factory-nginx`, image `nginx:1.27-alpine` |
| Nginx host bind | `127.0.0.1:9000:80` |
| Nginx generated config | `.factory/nginx/members.conf` (mounted to `/etc/nginx/conf.d/default.conf:ro`) |
| Generated member map | `members-map.yaml` at repo root |

Docker labels (required, used by reconcile and the Phase 4 stop script):
`factory.managed=true` on every container created by the install script (members and
nginx), `factory.role=member` + `factory.route=<route>` on members, and
`factory.role=nginx` on `factory-nginx`. Add a config/image hash label for change
reconciliation.

## Member environment mapping

Each container receives:

| Env | Value |
|---|---|
| `PROVIDER` | `global_config.yaml` top-level `provider` |
| `MODEL` | member `model` |
| `PROVIDER_API_KEY` | `.env` `PROVIDER_API_KEY` |
| `API_TOKEN` | `.env` `MEMBER_API_TOKEN` |
| `PLAYWRIGHT` | `1` if member `playwright: true`, else `0` |
| `INSTRUCTION_FILE` | `/var/ok.md` |
| `GIT_ACCESS` | `1` if `git_access: true`, else `0` |
| `GIT_REPO` | member `git_repo`, if present |
| `GIT_SSH_KEY` | member `git_ssh_key`, if present |
| `GIT_SSH_KEY_FILE` | `/var/git-ssh-key` if `git_ssh_key_file` set (host file bind-mounted read-only there) |

Mounts:

- `.factory/members/<route>/workspace` → `/workspace` (read-write)
- `.factory/members/<route>/data` → `/data` (read-write)
- instruction file → `/var/ok.md` (read-only)
- optional `git_ssh_key_file` → `/var/git-ssh-key` (read-only)

Members publish **no host ports**; they are reachable only from `factory-net`.

## Generated `members-map.yaml`

Rewrite atomically on each install from `global_config.yaml`:

```yaml
# Generated by install.sh. Do not edit; edit global_config.yaml and re-run install.
gateway:
  base_url: http://127.0.0.1:9000
  auth_env: MEMBER_API_TOKEN
members:
  qa-member:
    docker_name: factory-qa-member
    base_path: /v1/qa-member
    instruction_file: roles/qa.md
    model: claude-sonnet-4-6
    playwright: true
```

- Manager reads this file to know the base URL, route prefixes, member names, and which
  env var holds the token. Do **not** put the token value or API key in this file.

## Generated nginx config

For each member route, generate locations equivalent to:

- `GET/POST /v1/<route>/...` → `http://factory-<route>:8080/api/v1/...`
  (prefix stripped, `/api/v1/` prepended)
- `GET /v1/<route>/health` → `http://factory-<route>:8080/health`

Requirements:

- `proxy_read_timeout 180s` (and send timeout aligned) so long-poll `wait` calls work.
- Forward the incoming `Authorization` header unchanged to the member
  (`proxy_set_header Authorization $http_authorization;`), so the member checks
  `Authorization: Bearer <MEMBER_API_TOKEN>`; nginx itself does not invent tokens.
- `/v1/<route>/health` works without auth (Phase 1 `/health` is unauthenticated).
- Validate generated config (`nginx -t` in the nginx container or one-shot) before
  reloading; never reload with invalid config.

## Install flow

1. **Validate inputs** (`.env`, `global_config.yaml`, instruction files, route names,
   git key file paths). Fail fast on any invalid/missing input; no Docker changes yet.
2. **Preconditions**: Docker daemon reachable; `docker` and `node`/`npm` available;
   required build tools present.
3. **Build image**: build `team-member:local` from `docker/team-member` every run (Docker
   layer cache makes this fast). Capture resulting image ID.
4. **Network**: create `factory-net` if missing.
5. **Reconcile members** (deterministic order):
   - create `.factory/members/<route>/workspace` and `/data` if missing; preserve
     existing contents and never delete them;
   - desired spec = image ID + env + mounts; compare with existing container:
     - missing → create + start;
     - same spec and stopped → start;
     - same spec and running → leave running;
     - different spec/image or instruction content → remove + recreate (data and
       workspace survive on host);
   - set container name/routing labels; no host ports; restart policy `unless-stopped`;
   - remove stale managed `factory-*` member containers whose route is no longer in
     `global_config.yaml`; keep their workspace/data dirs.
6. **Wait for each member's Docker health** (`docker inspect` health status) with a
   timeout (recommend 300s because first Playwright setup can take minutes). On failure
   print the member's recent container logs and exit non-zero.
7. **Write generated files** atomically: `members-map.yaml` and
   `.factory/nginx/members.conf`.
8. **Start/reload nginx**:
   - if `factory-nginx` missing/stopped: `docker run -d --name factory-nginx --network
     factory-net -p 127.0.0.1:9000:80 -v <abs members.conf>:/etc/nginx/conf.d/default.conf:ro
     --restart unless-stopped nginx:1.27-alpine`;
   - if running: run `nginx -t` then `nginx -s reload`;
   - nginx starts strictly after members exist so Docker DNS names resolve; reload
     again after any member recreate so changed container IPs are picked up.
9. **Health check through nginx**: for every member, call
   `GET http://127.0.0.1:9000/v1/<route>/health`, expecting HTTP 200
   `{"ok":true}` (retry/poll to a timeout). Also verify one authenticated call
   `GET /v1/<route>/status` with `Authorization: Bearer $MEMBER_API_TOKEN` returns
   200, confirming header pass-through. On failure: print diagnostics (member health,
   logs tail, generated config) and exit non-zero, leaving containers for inspection.
10. **Success summary**: print gateway base URL, routes, image tag, map path, and remind
    that authenticated calls need `Authorization: Bearer $MEMBER_API_TOKEN` from `.env`.
    Never print the token or API key values.

Idempotent rerun: rebuilding unchanged config keeps containers; data and workspaces
persist; changed member configs/image recreate only affected containers; regenerated
map/nginx config are reloaded; all health checks run again.

## Implementation

- `install.sh` at repo root: thin bash wrapper that verifies Node/Docker prerequisites,
  ensures `tools/install` dependencies are installed (`npm ci` when needed), and invokes
  `node tools/install/install.mjs`.
- `tools/install/` Node ESM source using the `yaml` package for YAML parsing, Node
  `child_process` for Docker commands, and built-in `fetch` for HTTP health checks.
  Include `package.json` + lockfile. No host `jq`/`curl` requirement.
- Root examples: `.env.example`, `global_config.example.yaml`.
- Root `.gitignore`: ignore `.env`, `.factory/`, and generated `members-map.yaml`.
- Do not change `docker/team-member/` behavior; the install script must work with the
  Phase 1 image contract as-is. (If a blocking bug is found, report it.)

## Acceptance tests

- Missing `.env`/keys, missing/invalid `global_config.yaml`, missing instruction file,
  invalid route name, or missing git key file → fail before Docker changes.
- `install.sh` builds `team-member:local` from `docker/team-member`.
- Start with two members (e.g. `qa-member` with playwright false, `dev-member` with
  playwright false or true if feasible):
  - `.factory/members/<route>/{workspace,data}` created;
  - containers `factory-<route>` run on `factory-net` with no host ports and correct env;
  - instruction file was copied/renamed to `/data/pi-agent/AGENTS.md` inside the container
    (`docker exec ... cat /data/pi-agent/AGENTS.md`);
  - `members-map.yaml` and `.factory/nginx/members.conf` generated with expected routes;
  - `GET /v1/<route>/health` returns 200 for each member;
  - `GET /v1/<route>/status` is 401 without token and 200 with
    `Authorization: Bearer $MEMBER_API_TOKEN`;
  - nginx listens only on `127.0.0.1:9000`.
- Rerun with unchanged config leaves containers intact; change a member's model/
  instruction/playwright → only affected container recreated, data persists, nginx
  reloaded, health passes again.
- Remove a member from config → stale container removed, stale route gone from nginx,
  data dir retained; other members still healthy.
- Invalid generated nginx config / unhealthy container → install exits non-zero with
  useful logs.

## Out of scope

- Prebuilt images, GHCR, GitHub Actions (Phase 2 dropped).
- Manager `AGENTS.md`, `flow.yaml`, task orchestration.
- `down` / `status` / `update` CLI commands.
- Shared workspaces between members (each member has its own dirs).
- k3s or other orchestrators.
