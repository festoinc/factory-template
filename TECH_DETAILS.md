# Technical Details

Architecture, internals, configuration, and operational reference for Local Agent
Factory. For first-time setup, follow [INSTALLATION.md](INSTALLATION.md).

## Architecture at a glance

```text
Project root (regular non-git folder after install)
  ├─ AGENTS.md                 # manager instructions (project root)
  └─ .factory/                 # factory home: all factory files + state
      ├─ install.sh, stop.sh, delete.sh, tools/, docker/, ui/, templates/, docs...
      ├─ .env, global_config.yaml, PROJECT.md, flow.yaml,
      │  how_to_work_with_tasks.md, instruction files
      ├─ members-map.yaml
      └─ members/<route>/workspace, members/<route>/data
              │
Manager Pi session (cwd = project root)
  ├─ reads AGENTS.md, .factory/PROJECT.md, .factory/how_to_work_with_tasks.md,
  │  .factory/flow.yaml, .factory/members-map.yaml
  ├─ prepares handoffs in .factory/members/<route>/workspace
  ├─ tracks tasks via gh / configured external tracker/chat
  └─ HTTP + Bearer token → http://127.0.0.1:9000/v1/<route>/...
                                      │
                            factory-nginx (loopback 9000)
                             ├─ /ui/          → factory-ui (dashboard, Basic auth)
                             ├─ /api/ui/      → factory-ui (Basic auth)
                             ├─ /             → 302 /ui/
                             └─ /v1/<route>/ → factory-<route>:8080 member API

factory-<route> (one container per member)
  Pi agent + SQLite task store + REST API, own /workspace and /data
```

All containers share the `factory-net` Docker network. Only nginx publishes a host
port (`127.0.0.1:9000`); members and UI are reachable only through the gateway.

## Layout

### Source / template checkout (the GitHub repo)

```text
docker/team-member/   Team-member image: Pi + SQLite + REST API
ui/                   Dashboard: React/Vite frontend + Node backend
tools/install/        Installer implementation (Node 24, YAML parsing, snapshots)
templates/            PROJECT.md, flow.yaml, manager AGENTS.md templates
how_to_work_with_tasks.md  Shared task/result contract (report_result, statuses, API)
phases/               Design specs / decision history per phase
install.sh            Bootstrap + build/reconcile/health-check the factory
stop.sh               Gracefully stop managed containers (preserve data)
delete.sh             Tear down containers/network and delete runtime state
.env.example          Shared secrets template
global_config.example.yaml  Member roster template
INSTALLATION.md       Step-by-step first-time install instructions for an AI agent
```

### Installed project layout (after first `./install.sh`)

On first run from a fresh checkout, `install.sh` moves all repository files and setup
inputs into `.factory/`, removes the clone's `.git/`, creates `.factory/.factory-home`,
and re-executes `.factory/install.sh`. The project root then contains only:

```text
<project-root>/
  AGENTS.md            # manager instructions (created in installation Step 10)
  .factory/            # factory home: everything factory-related
    install.sh stop.sh delete.sh tools/ docker/ ui/ templates/ phases/ docs...
    .env global_config.yaml PROJECT.md flow.yaml how_to_work_with_tasks.md
    <instruction files, e.g. roles/*.md>
    members-map.yaml   # generated
    nginx/members.conf # generated
    ui-data/           # sanitized UI snapshot (generated)
    members/<route>/workspace + members/<route>/data
```

Product/project files live in the project root after install. Factory files under
`.factory/` are infrastructure. The project root has no `.git` after install; it is a
regular non-git project folder. Subsequent installs/reruns run `.factory/install.sh`
from the project root.

## Components

### Team-member containers (`docker/team-member/`)

- Base: Node 24 image with Pi agent (`@earendil-works/pi-coding-agent` pinned),
  SQLite via Node's built-in `node:sqlite`, bash, ripgrep, jq, curl, git, openssh.
- Each container runs a small REST API wrapper and a single-task worker backed by
  `/data/state.db`.
- Persistent paths:
  - `/workspace` ← `.factory/members/<route>/workspace` (private per-member files)
  - `/data` ← `.factory/members/<route>/data` (SQLite, Pi session/agent state,
    persistent `pi-agent/AGENTS.md`, `docs/project.md`,
    `docs/how_to_work_with_tasks.md`, SSH keys, Playwright cache)
- Member API (`Authorization: Bearer $MEMBER_API_TOKEN`):
  - `GET /health` (unauthenticated liveness)
  - `GET /api/v1/lessons` and `POST /api/v1/lessons/:id/review` (review also requires a UI credential)
  - `GET /api/v1/status`
  - `POST /api/v1/tasks`, `GET /api/v1/tasks`, `GET /api/v1/tasks/:id`,
    `GET /api/v1/tasks/:id/wait`, `POST /api/v1/tasks/:id/cancel`
  - `GET|PUT /api/v1/files/agents-md`, `GET|PUT /api/v1/files/project-md`,
    `GET|PUT /api/v1/files/tasks-guide` (exposed through nginx as
    `/v1/<route>/files/...`; JSON `{"content":"..."}` for `PUT`, response
    `{"file","filename","content"}`; 256 KiB limit, UTF-8 Markdown validation,
    non-empty/whitespace-only rejected, atomic writes, consistent JSON errors; no
    content/token logging; GET/PUT only, other methods 405)
  - `POST /api/v1/session/reset` (creates a fresh session id; tasks always run in fresh
    sessions; no reset/rollback endpoint for documents)
  - Every task runs in a fresh Pi session (created at task start, disposed at task end);
    no conversation history is carried across tasks or restarts.
  - Task statuses: `queued | running | done | failed | cancelled | interrupted`
  - `result` (JSON from `report_result`), `final_text` (last assistant message), and
    `error` are stored in SQLite and returned by the task API.
- Each member gets its own instruction file seeded into `/data/pi-agent/AGENTS.md`
  only when missing (API edits preserved on restart) with pointers to the task guide
  and project description, in this order:
  1. `Please read how to work with tasks here: /var/how_to_work_with_tasks.md`
  2. `Project details are available in /var/project.md`
  `PUT .../agents-md` strips existing canonical pointer lines and appends this exact
  block once (blank line separation, trailing newline); submitting a full effective
  file is idempotent and pointer-only content is rejected.
- Per-container document copies live at `/data/docs/project.md` and
  `/data/docs/how_to_work_with_tasks.md`. The entrypoint seeds missing copies from
  read-only mounts `/seed/PROJECT.md` (`PROJECT_SEED_FILE`) and
  `/seed/how_to_work_with_tasks.md` (`TASKS_GUIDE_SEED_FILE`) and preserves existing
  copies on restart. `/var/project.md` (`PROJECT_FILE`) and
  `/var/how_to_work_with_tasks.md` (`TASKS_GUIDE_FILE`) remain the agent-facing paths
  and are symlinks to the per-container copies.
- Every task runs in a fresh Pi session: `PiRunner` creates a new `SessionManager`
  and `AgentSession` at task start, stores the new session id in SQLite `meta`
  (`pi_session_id`), and disposes the session when the task finishes. Old session
  files remain under `/data` for audit/debugging, but conversation history is never
  reused across tasks or restarts. Because each task builds its resource loader from
  the current `/data/pi-agent/AGENTS.md`, document API edits apply to the next task
  automatically without session reset or container restart.
  `PROJECT.md`/`how_to_work_with_tasks.md` are read at task runtime from `/var/...`.
- Optional per member: `PLAYWRIGHT=1` installs Chromium into `/data/playwright` on
  first start; `GIT_ACCESS=1` configures SSH/repo access, otherwise git is denied by
  a PATH shim. Full env/API reference: `docker/team-member/README.md`.

### Installer (`install.sh`, `tools/install/`)

Requirements: Docker daemon reachable, Node.js >= 20, npm.

On a fresh source checkout, `install.sh` checks prerequisites, moves everything
except `.git/`, `.factory/`, and `AGENTS.md` into `.factory/`, removes `.git/`, and
re-executes `.factory/install.sh`. From then on it runs from the factory home
(`.factory`) with relative files resolving against `.factory/`.

Validation runs before Docker changes:

- `.factory/.env` must define non-empty `PROVIDER_API_KEY`, `MEMBER_API_TOKEN`,
  `UI_USER`, and `UI_PASS` (the HTTP Basic auth login for the UI; password is never
  printed/logged/snapshotted).
- `.factory/PROJECT.md` is mandatory: regular, non-empty (whitespace-only rejected),
  no secrets. Mounted read-only into every member as a seed at `/seed/PROJECT.md`
  (`PROJECT_SEED_FILE=/seed/PROJECT.md`); `PROJECT_FILE=/var/project.md` stays the
  agent-facing symlink to `/data/docs/project.md`. Seed content participates in the
  member spec hash (changes recreate member containers while preserving workspace and
  `/data`, so existing per-container copies survive unless data is deleted).
- `.factory/how_to_work_with_tasks.md` is mandatory (shipped file): regular,
  non-empty; mounted read-only at `/seed/how_to_work_with_tasks.md` with env
  `TASKS_GUIDE_SEED_FILE=/seed/how_to_work_with_tasks.md`;
  `TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md` stays the agent-facing symlink to
  `/data/docs/how_to_work_with_tasks.md`; content participates in the member spec
  hash.
- `.factory/global_config.yaml` requires global `provider` and at least one member.
  Member keys are route names matching `^[a-z0-9][a-z0-9-]*$`; `nginx` is reserved.
  Supported member keys: `model`, `instruction_file`, `playwright`, `git_access`,
  `git_repo`, `git_ssh_key`, `git_ssh_key_file`. Unknown/extra keys are rejected.
  Relative paths resolve against the factory home (`.factory/`); instruction/key files
  must be regular files.

Reconciliation is idempotent:

- One container `factory-<route>` per member on `factory-net`, no host ports.
- `.factory/members/<route>/{workspace,data}` are created if missing and preserved.
- Containers are labeled `factory.managed=true`; members have `factory.role=member`
  and `factory.route=<route>`; UI `factory.role=ui`; nginx `factory.role=nginx`.
  Config/image/`PROJECT.md`/`how_to_work_with_tasks.md`/instruction hashes determine
  whether a container is kept, started, or recreated. Removed members have stale
  containers removed while their data dirs are kept.
- A sanitized UI snapshot is written under `.factory/ui-data/` (install-time flow,
  factory `PROJECT.md`, sanitized member settings without git keys). Member documents
  on the Members page are fetched live from member APIs through the UI backend, not
  from the snapshot.
- `.factory/members-map.yaml` and `.factory/nginx/members.conf` are written atomically.
- `factory-ui` is started before nginx reload so Docker DNS resolves it.
- Install verifies Docker health, `/health` and authenticated `/status` through nginx
  for every member, and UI reachability (`/` and `/api/ui/config`). Never prints
  `PROVIDER_API_KEY`, `MEMBER_API_TOKEN`, or git keys.

### Gateway (`factory-nginx`)

- Image `nginx:1.27-alpine`, container `factory-nginx` on `factory-net`, host bind
  `127.0.0.1:9000:80`.
- Generated config `.factory/nginx/members.conf`:
  - `/v1/<route>/...` → `http://factory-<route>:8080/api/v1/...` (includes task,
    status, session, and `/files/...` document endpoints)
  - `= /v1/<route>/health` → `http://factory-<route>:8080/health`
  - `/ui/` → `http://factory-ui:3000/` (prefix stripped)
  - `/ui` and `/` → 302 redirect to `/ui/`
  - `/api/ui/` → `http://factory-ui:3000/api/ui/`
- UI paths and `/api/ui/*` require HTTP Basic auth (`UI_USER`/`UI_PASS`); the UI
  container's `/health` endpoint remains unauthenticated for Docker healthchecks.
- Long-poll timeout: `proxy_read_timeout`/`proxy_send_timeout` 180s.
- Forwards the incoming `Authorization` header unchanged; members validate the shared
  `MEMBER_API_TOKEN`.

### Dashboard (`factory-ui`, source in `ui/`)

- React + Vite + Tailwind CSS + shadcn-style UI components; Node 24 ESM backend
  serving the built SPA and JSON API.
- Container `factory-ui` (`factory-ui:local`) on `factory-net`, no host port, mount
  `.factory/ui-data:/ui-data:ro`, env `MEMBER_API_TOKEN`, `UI_USER`, `UI_PASS`, `LESSON_REVIEW_KEY`
  (backend-only), `GATEWAY_URL=http://factory-nginx`, `UI_DATA_DIR=/ui-data`.
- UI is served at `http://127.0.0.1:9000/ui/` (Vite base `/ui/`, React Router
  basename `/ui`); `/` redirects to `/ui/`. HTTP Basic auth (`UI_USER`/`UI_PASS`) is
  enforced by the UI backend for UI pages/assets and `/api/ui/*` (401 without valid
  credentials, except unauthenticated `/health` for the container healthcheck).
  The frontend calls `/api/ui/...` (relative to origin root, not under `/ui/`).
- Pages:
  - **Flow** (`/`): vertical outline of `flow.yaml` stages with owners
    (`human`/`member`), all stage settings, conditional transitions, sanitized member
    settings, provider, and rendered `PROJECT.md`. No agent markdown here.
  - **Lessons** (`/lessons`) lists candidates by member and status. Select severity
    and approve or reject each candidate. The page refreshes every 60 seconds and
    on demand. The history preserves the proposed and final severity, task ID,
    review time and publication state.
  - **Members** (`/members`): all members with health (`healthy`/`degraded`/
    `unreachable`), busy/idle, current task status/message/start, queue counts,
    flags, last updated; each card has read-only live viewers for that member's
    `AGENTS.md` (effective role instructions plus both pointer lines), `PROJECT.md`,
    and `how_to_work_with_tasks.md` with rendered/raw modes, loading/error/retry
    states, and a per-container description. Pressing **Refresh** increments a
    refresh token so open viewers reload live content; closed viewers fetch fresh
    content on next open.
- Backend endpoints (read-only): `GET /health`, `GET /api/ui/config`,
  `GET /api/ui/status`, `GET /api/ui/members/:route/agents`,
  `GET /api/ui/members/:route/project`, `GET /api/ui/members/:route/tasks-guide`.
  The document endpoints fetch live `GET /v1/<route>/files/...` from the member
  through nginx with backend-only `MEMBER_API_TOKEN`, a bounded timeout, and JSON
  error mapping (`404` unknown route/missing doc, `502` upstream unavailable,
  `504` timeout) with no snapshot fallback and no token/secret leakage.
- Status poller: immediate poll at startup (with retry while nginx starts), then every
  60s (default; `UI_POLL_INTERVAL_MS` env can override) without overlapping polls.
  Calls members through nginx with `Authorization: Bearer $MEMBER_API_TOKEN` and a
  5s timeout; caches results. Browser polls `/api/ui/status` every 60s plus manual
  refresh.
- Static UI data is a deployment snapshot: editing `.factory/flow.yaml`,
  `.factory/PROJECT.md`, `.factory/global_config.yaml`, or role instructions does
  **not** update the UI snapshot (config/Flow page) live; rerun
  `.factory/install.sh` to regenerate `.factory/ui-data` and recreate `factory-ui`
  if its snapshot or image changed. Member statuses poll live and member documents
  load live per member via the document endpoints; per-member document API edits are
  visible on Refresh without redeploying.
- Installer verifies UI health by checking unauthenticated `/ui/` and
  `/api/ui/config` return 401 and Basic-auth requests return 200; `/health` remains
  unauthenticated for Docker healthchecks.
- UI login uses HTTP Basic auth. Only lesson reviews can change state through the UI. No
  `.env`, provider key, `MEMBER_API_TOKEN`, `UI_PASS`, or git keys are mounted into
  the snapshot or returned to the browser.

### Lesson review

When a turn reaches `done`, the member saves candidates from its final report in
`lesson_candidates` in `/data/state.db` (schema version 2). The task transition and
inserts share a transaction. Identical lesson text within a task counts once.
Each candidate starts pending. Rejection retains the record without writing a file.

| Approved severity | Destination |
|---|---|
| Normal | `/data/lessons/normal/<id>.md` |
| Important | `/data/lessons/important/<id>.md` |
| Critical | Managed section of `/data/pi-agent/AGENTS.md` before the two pointers |

Only critical rules load on every new task. Members can consult other files when
relevant. Host paths start at `.factory/members/<route>/data/`. These records and
files follow the existing member data lifecycle, including deletion by `delete.sh`.

The browser uses `GET /api/ui/members/:route/lessons` and
`POST /api/ui/members/:route/lessons/:id/review`. POST requires a same-origin JSON
request with `X-Lesson-Review: 1` and a body such as
`{"status":"approved","severity":"important"}`. The backend accepts only configured
members. The installer stores a private random key in `members/.lesson-review-key`
outside the member mounts. The UI backend derives a per-member credential from
this key and supplies it to the member with the ordinary bearer token. Each
member receives only the credential digest in `LESSON_REVIEW_HASH`. A standalone
member without a digest rejects reviews. This check covers the review API.
Member tools still have filesystem access to their own writable data and the
existing document API remains available for role edits.

Decisions are final. A conflicting review gets HTTP 409. Retrying an identical
decision is safe. The member records approval before publishing with an atomic
file replacement. If publication fails, the Approved tab shows a retry action.
The server also retries unpublished approvals on startup. Replacing role
instructions through the document API preserves the generated critical section.

### Manager and templates

- Manager is a Pi session started from the **project root** (where `AGENTS.md` lives);
  Pi auto-loads `AGENTS.md`.
- `.factory/how_to_work_with_tasks.md`: shared guide explaining
  `report_result({outcome, summary, artifacts?, lesson_candidates?})`, status lifecycle, SQLite fields,
  and API result fields; referenced from both member and manager `AGENTS.md`.
- `templates/manager-AGENTS.md`: manager instructions (delegation API, member
  document editing API with curl examples/pointer behavior/per-container semantics,
  workspace handoff, flow execution, human-owned stages, task
  tracking/external communication, safety). Paths reference the factory home
  `.factory/`; ends with
  `Please read how to work with tasks here: .factory/how_to_work_with_tasks.md`
  followed by final line `Project details are available in .factory/PROJECT.md`.
- `templates/flow.yaml`: workflow template. Every stage requires `owner: member`
  (with `member: <route>`) or `owner: human` (no `member`); `gate: human` is an
  approval checkpoint, separate from ownership.
- `templates/PROJECT.md`: mandatory project-wide description/rules copied to
  `PROJECT.md` before install (moves to `.factory/PROJECT.md` after install).
  Member-specific duties stay in role instruction files; workflow stays in
  `.factory/flow.yaml`; secrets stay in `.factory/.env`.
- `.factory/members-map.yaml` (generated): gateway base URL, `auth_env`, member route
  → docker name/base path/instruction file/model/playwright metadata.

## Stop

Run from the project root:

```bash
.factory/stop.sh
```

Stops all managed containers gracefully (`docker stop --time 30`): nginx first, then
UI and members. It only stops containers; it never removes containers, images,
volumes, `factory-net`, state under `.factory/` (members, nginx config, `ui-data`,
`members-map.yaml`), inputs/config/source under `.factory/`, or root `AGENTS.md`.
Unrelated containers are untouched. Idempotent; continues on failures and exits
non-zero if any stop fails; fails clearly if Docker is unavailable. Re-running
`.factory/install.sh` after stop starts the existing containers and preserves
workspace/`/data`.

## Delete

Run from the project root to tear down containers and factory runtime state:

```bash
.factory/delete.sh
```

Requires Docker reachable; if not, fails non-zero without deleting files. Stops
managed containers gracefully (nginx first, then UI and members), then removes every
container labeled `factory.managed=true` with `docker rm -f -v` (including anonymous
volumes). If any managed container cannot be removed, aborts before deleting data and
exits non-zero. Removes `factory-net` when present (fails if in use by unrelated
containers; never removes unrelated containers). Deletes only the runtime state
inside `.factory/`:

- `.factory/members/` (member workspaces, SQLite/Pi sessions, per-container
  document copies under `/data/docs` and `/data/pi-agent/AGENTS.md`, keys, Playwright
  cache; deleting removes overrides so a fresh install reseeds from host inputs)
- `.factory/nginx/` (generated config)
- `.factory/ui-data/` (UI snapshot)
- `.factory/members-map.yaml`

Preserves factory source/docs/config/inputs under `.factory/` (`.env`,
`global_config.yaml`, `PROJECT.md`, `flow.yaml`, instruction/role files,
`how_to_work_with_tasks.md`, scripts, tools, images source), project root `AGENTS.md`,
container images (`team-member:local`, `factory-ui:local`, `nginx:1.27-alpine`), and
all unrelated Docker resources. Never runs `docker system prune`. Non-interactive and
idempotent; exits 0 when already clean. Re-running `.factory/install.sh` afterwards
creates fresh runtime state and containers.

## Tests

From the source checkout:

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

After installation, source lives under `.factory/` (e.g.
`.factory/docker/team-member`, `.factory/ui`). End-to-end install/update/stop/delete
verification requires Docker and uses temporary inputs (`.env`,
`global_config.yaml`, `PROJECT.md`, `flow.yaml`, role files) in a disposable copy of
the repo.

## Design history

Phase specs and decisions live in `phases/`.

## License

MIT — see [LICENSE](LICENSE).
