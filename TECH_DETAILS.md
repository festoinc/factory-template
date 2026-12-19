# Technical Details

Architecture, internals, configuration, and operational reference for Local Agent
Factory. For first-time setup, follow [INSTALLATION.md](INSTALLATION.md).

## Architecture at a glance

```text
Manager Pi session (runtime repo root)
  ├─ reads AGENTS.md, PROJECT.md, how_to_work_with_tasks.md, flow.yaml, members-map.yaml
  ├─ prepares handoffs in .factory/members/<route>/workspace
  ├─ tracks tasks via gh / configured tracker
  └─ HTTP + Bearer token → http://127.0.0.1:9000/v1/<route>/...
                                      │
                            factory-nginx (loopback 9000)
                             ├─ /             → factory-ui (read-only dashboard)
                             ├─ /api/ui/      → factory-ui
                             └─ /v1/<route>/ → factory-<route>:8080 member API

factory-<route> (one container per member)
  Pi agent + SQLite task store + REST API, own /workspace and /data
```

All containers share the `factory-net` Docker network. Only nginx publishes a host
port (`127.0.0.1:9000`); members and UI are reachable only through the gateway.

## Repository layout

```text
docker/team-member/   Team-member image: Pi + SQLite + REST API
ui/                   Read-only dashboard: React/Vite frontend + Node backend
tools/install/        Installer implementation (Node 24, YAML parsing, snapshots)
templates/            PROJECT.md, flow.yaml, manager AGENTS.md templates
how_to_work_with_tasks.md  Shared task/result contract (report_result, task statuses, API)
phases/               Design specs / decision history per phase
install.sh            Build, reconcile, and health-check the factory
stop.sh               Gracefully stop managed containers (preserve data)
delete.sh             Tear down containers/network and delete factory data
.env.example          Shared secrets template
global_config.example.yaml  Member roster template
INSTALLATION.md       Step-by-step first-time install instructions for an AI agent
```

## Components

### Team-member containers (`docker/team-member/`)

- Base: Node 24 image with Pi agent (`@earendil-works/pi-coding-agent` pinned),
  SQLite via Node's built-in `node:sqlite`, bash, ripgrep, jq, curl, git, openssh.
- Each container runs a small REST API wrapper and a single-task worker backed by
  `/data/state.db`.
- Persistent paths:
  - `/workspace` ← `.factory/members/<route>/workspace` (private per-member files)
  - `/data` ← `.factory/members/<route>/data` (SQLite, Pi session/agent state, SSH
    keys, Playwright cache)
- Member API (`Authorization: Bearer $MEMBER_API_TOKEN`):
  - `GET /health` (unauthenticated liveness)
  - `GET /api/v1/status`
  - `POST /api/v1/tasks`, `GET /api/v1/tasks`, `GET /api/v1/tasks/:id`,
    `GET /api/v1/tasks/:id/wait`, `POST /api/v1/tasks/:id/cancel`
  - `POST /api/v1/session/reset`
  - Task statuses: `queued | running | done | failed | cancelled | interrupted`
- Each member gets its own instruction file staged as `/data/pi-agent/AGENTS.md` with
  pointers to the task guide and project description, in this order:
  1. `Please read how to work with tasks here: /var/how_to_work_with_tasks.md`
  2. `Project details are available in /var/project.md`
- `PROJECT.md` is mounted read-only at `/var/project.md` (`PROJECT_FILE`).
- `how_to_work_with_tasks.md` is mounted read-only at `/var/how_to_work_with_tasks.md`
  (`TASKS_GUIDE_FILE`); it documents the `report_result` tool, task status lifecycle,
  SQLite result/final_text fields, and reading task results via the API.
- Task `result` (JSON from `report_result`) and `final_text` (last assistant message)
  are stored in each member's SQLite `tasks` table and returned by the task API
  (`/api/v1/tasks/:id`, `/wait`, list).
- Optional per member: `PLAYWRIGHT=1` installs Chromium into `/data/playwright` on
  first start; `GIT_ACCESS=1` configures SSH/repo access, otherwise git is denied by
  a PATH shim. Full env/API reference: `docker/team-member/README.md`.

### Installer (`install.sh`, `tools/install/`)

Requirements: Docker daemon reachable, Node.js >= 20, npm.

`install.sh` validates inputs, builds images locally (`team-member:local` from
`docker/team-member`, `factory-ui:local` from `ui/`), and reconciles containers.
Validation runs before any Docker changes:

- `.env` must define non-empty `PROVIDER_API_KEY` and `MEMBER_API_TOKEN`.
- `PROJECT.md` at repo root is mandatory: regular, non-empty (whitespace-only
  rejected), no secrets. It is mounted read-only into every member at
  `/var/project.md` and changes to it recreate all member containers while
  preserving workspace and `/data`.
- `how_to_work_with_tasks.md` shipped at repo root is mandatory: regular, non-empty;
  mounted read-only into every member at `/var/how_to_work_with_tasks.md` with env
  `TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md`. Its content participates in the
  member spec hash.
- `global_config.yaml` requires global `provider` and at least one member. Member
  keys are route names matching `^[a-z0-9][a-z0-9-]*$`; `nginx` is reserved.
  Supported member keys: `model`, `instruction_file`, `playwright`, `git_access`,
  `git_repo`, `git_ssh_key`, `git_ssh_key_file`. Unknown/extra keys are rejected.
  Relative paths resolve against the repo root; instruction/key files must be regular
  files.

Reconciliation is idempotent:

- One container `factory-<route>` per member on `factory-net`, no host ports.
- `.factory/members/<route>/{workspace,data}` are created if missing and preserved.
- Containers are labeled `factory.managed=true`; members have `factory.role=member`
  and `factory.route=<route>`; UI `factory.role=ui`; nginx `factory.role=nginx`.
  Config/image/`PROJECT.md`/`how_to_work_with_tasks.md`/instruction hashes determine
  whether a container is kept, started, or recreated. Removed members have stale
  containers removed while their data dirs are kept.
- A sanitized UI snapshot is written under `.factory/ui/` (flow, `PROJECT.md`,
  sanitized member settings without git keys, per-member effective `AGENTS.md`).
- `members-map.yaml` and `.factory/nginx/members.conf` are written atomically.
- `factory-ui` is started before nginx reload so Docker DNS resolves it.
- Install verifies Docker health, `/health` and authenticated `/status` through nginx
  for every member, and UI reachability (`/` and `/api/ui/config`). Never prints
  `PROVIDER_API_KEY`, `MEMBER_API_TOKEN`, or git keys.

### Gateway (`factory-nginx`)

- Image `nginx:1.27-alpine`, container `factory-nginx` on `factory-net`, host bind
  `127.0.0.1:9000:80`.
- Generated config `.factory/nginx/members.conf`:
  - `/v1/<route>/...` → `http://factory-<route>:8080/api/v1/...`
  - `= /v1/<route>/health` → `http://factory-<route>:8080/health`
  - `/api/ui/` and `/` → `factory-ui:3000`
- Long-poll timeout: `proxy_read_timeout`/`proxy_send_timeout` 180s.
- Forwards the incoming `Authorization` header unchanged; members validate the shared
  `MEMBER_API_TOKEN`.

### Dashboard (`factory-ui`, source in `ui/`)

- React + Vite + Tailwind CSS + shadcn-style UI components; Node 24 ESM backend
  serving the built SPA and read-only JSON API.
- Container `factory-ui` (`factory-ui:local`) on `factory-net`, no host port, mount
  `.factory/ui:/ui-data:ro`, env `MEMBER_API_TOKEN` (backend-only),
  `GATEWAY_URL=http://factory-nginx`, `UI_DATA_DIR=/ui-data`.
- Pages:
  - **Flow** (`/`): vertical outline of `flow.yaml` stages with owners
    (`human`/`member`), all stage settings, conditional transitions, sanitized member
    settings, provider, and rendered `PROJECT.md`. No agent markdown here.
  - **Members** (`/members`): all members with health (`healthy`/`degraded`/
    `unreachable`), busy/idle, current task status/message/start, queue counts,
    flags, last updated; each card can load only that member's effective `AGENTS.md`
    (role instructions plus both pointer lines).
- Backend endpoints (read-only): `GET /health`, `GET /api/ui/config`,
  `GET /api/ui/status`, `GET /api/ui/members/:route/agents`.
- Status poller: immediate poll at startup (with retry while nginx starts), then every
  60s (default; `UI_POLL_INTERVAL_MS` env can override) without overlapping polls.
  Calls members through nginx with `Authorization: Bearer $MEMBER_API_TOKEN` and a
  5s timeout; caches results. Browser polls `/api/ui/status` every 60s plus manual
  refresh.
- Static UI data is a deployment snapshot: editing `flow.yaml`, `PROJECT.md`,
  `global_config.yaml`, or role instructions does **not** update the UI live; rerun
  `./install.sh` to regenerate `.factory/ui` and recreate `factory-ui` if its snapshot
  or image changed. Member statuses remain live via polling.
- No auth/login; UI is exposed only through nginx on loopback. No mutation endpoints;
  the UI is view-only. No `.env`, provider key, `MEMBER_API_TOKEN`, or git keys are
  mounted into the snapshot or returned to the browser.

### Manager and templates

- Manager is a Pi session started in the runtime repo root; Pi auto-loads `AGENTS.md`.
- `how_to_work_with_tasks.md`: shared guide (shipped at repo root) explaining
  `report_result({outcome, summary, artifacts?})`, status lifecycle, SQLite fields,
  and API result fields; referenced from both member and manager `AGENTS.md`.
- `templates/manager-AGENTS.md`: manager instructions (delegation API, workspace
  handoff, flow execution, human-owned stages, task tracking via `gh`/configured
  tracker, safety). Ends with the task-guide pointer line followed by
  `Project details are available in PROJECT.md`.
- `templates/flow.yaml`: workflow template. Every stage requires `owner: member`
  (with `member: <route>`) or `owner: human` (no `member`); `gate: human` is an
  approval checkpoint, separate from ownership.
- `templates/PROJECT.md`: mandatory project-wide description/rules copied to runtime
  root `PROJECT.md`. Member-specific duties stay in role instruction files; workflow
  stays in `flow.yaml`; secrets stay in `.env`.
- `members-map.yaml` (generated): gateway base URL, `auth_env`, member route →
  docker name/base path/instruction file/model/playwright metadata.

## Stop

Run from the repo root:

```bash
./stop.sh
```

Stops all managed containers gracefully (`docker stop --time 30`): nginx first, then
UI and members. It only stops containers; it never removes containers, images,
volumes, `factory-net`, `.factory/` (including the UI snapshot), `members-map.yaml`,
`.env`, `global_config.yaml`, `PROJECT.md`, or instruction files. Unrelated
containers are untouched. Idempotent; continues on failures and exits non-zero if any
stop fails; fails clearly if Docker is unavailable. Re-running `./install.sh` after
stop starts the existing containers and preserves workspace/`/data`.

## Delete

Run from the repo root to completely tear down the factory:

```bash
./delete.sh
```

Requires Docker reachable; if not, fails non-zero without deleting files. Stops
managed containers gracefully (nginx first, then UI and members), then removes every
container labeled `factory.managed=true` with `docker rm -f -v` (including anonymous
volumes). If any managed container cannot be removed, aborts before deleting data and
exits non-zero. Removes `factory-net` when present (fails if in use by unrelated
containers; never removes unrelated containers). Deletes only `.factory/` and
`members-map.yaml` under the repo root — including member workspaces/`/data` and the
`.factory/ui` snapshot. Preserves `.env`, `global_config.yaml`,
`PROJECT.md`, instruction/role files, the rest of the repo, `team-member:local`,
`factory-ui:local`, `nginx:1.27-alpine`, and all unrelated Docker resources. Never
runs `docker system prune`. Non-interactive and idempotent; exits 0 when already
clean. Re-running `./install.sh` afterwards creates a fresh factory.

## Tests

```bash
# Team-member image/smoke tests
cd docker/team-member
npm ci && npm run build && npm test

# UI backend tests and production build
cd ../../ui
npm ci && npm test && npm run build

# Local image builds
docker build -t team-member:local docker/team-member
docker build -t factory-ui:local ui
```

End-to-end install/update/stop/delete verification requires Docker and uses temporary
inputs (`.env`, `global_config.yaml`, `PROJECT.md`, role files) that are not committed.

## Design history

Phase specs and decisions live in `phases/`.

## License

MIT — see [LICENSE](LICENSE).
