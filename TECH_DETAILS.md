# Technical Details

Architecture, internals, configuration, and operational reference for Local Agent
Factory. For first-time setup, follow [INSTALLATION.md](INSTALLATION.md).

## Architecture at a glance

```text
Project root (regular non-git folder after install)
  ├─ AGENTS.md                 # manager instructions (project root)
  └─ .factory/                 # factory home: all factory files + state
      ├─ install.sh, team.sh, stop.sh, delete.sh, emergency-stop.sh, tools/, docker/, ui/, templates/, docs...
      ├─ .env, global_config.yaml, PROJECT.md, flow.yaml,
      │  how_to_work_with_tasks.md, instruction files
      ├─ members-map.yaml, workflows/generation-<N>.yaml  # published manager state (+ generation)
      ├─ manager.sh, MANAGER.md, TRAINING.md, OPERATOR.md, API.md  # export + split guides
      ├─ runtime/installation-id, applied.json, pending.json, operations/, install.lock
      ├─ nginx/conf.d/members.conf, nginx/staged/...  # active include dir + staging
      ├─ ui-data/manifest.json, generations/<gen>/..., generation.json # UI snapshots + live generation
      └─ members/<route>/workspace, members/<route>/data
              │
Manager Pi session (cwd = project root)
  ├─ reads AGENTS.md, .factory/PROJECT.md, .factory/how_to_work_with_tasks.md,
  │  .factory/members-map.yaml and its published workflow_file
  │  (.factory/workflows/generation-<N>.yaml)
  ├─ prepares handoffs in .factory/members/<route>/workspace
  ├─ tracks tasks via gh / configured external tracker/chat
  └─ HTTP + Bearer token → http://127.0.0.1:9000/v1/<route>/...
                                      │
                            factory-nginx (loopback 9000)
                             ├─ /ui/          → factory-ui (dashboard, Basic auth)
                             ├─ /api/ui/      → factory-ui (Basic auth)
                             ├─ /api/manager/generation → factory-ui (Bearer MEMBER_API_TOKEN)
                             ├─ /             → 302 /ui/
                             └─ /v1/<route>/ → factory-<route>:8080 member API

factory-<route> (one container per member)
  Pi agent + SQLite task store + REST API, own /workspace and /data
  └─ when docker_access: isolated: factory-docker_<route> (privileged DinD)
     own /var/lib/docker and per-route unix socket, shared /workspace only,
     attached to a dedicated route network with alias "docker"
```

All containers share the `factory-net` Docker network. Only nginx publishes a host
port (`127.0.0.1:9000`); members and UI are reachable only through the gateway.
Members with `docker_access: isolated` also attach to their own route network; their
Docker companion is never attached to `factory-net` and publishes no outer host
ports.

## Layout

### Source / template checkout (the GitHub repo)

```text
docker/team-member/   Team-member image: Pi + SQLite + REST API
ui/                   Dashboard: React/Vite frontend + Node backend
tools/install/        Installer implementation (Node 24, YAML parsing, snapshots)
templates/            PROJECT.md, flow.yaml, manager AGENTS.md templates
how_to_work_with_tasks.md  Shared task/result contract (report_result, statuses, API)
phases/               Design specs / decision history per phase
install.sh            Bootstrap + build/reconcile/health-check the factory (+ --plan migration)
team.sh               Routine plan/apply/recover for a running factory
stop.sh               Gracefully stop this installation's containers (preserve data)
delete.sh             Tear down this installation + delete runtime state
tools/install/emergency-stop.sh  Launcher template (installer writes embedded-path launcher)
tools/install/phase16-fixtures.mjs  Reusable fake Docker/member fixtures for tests
tools/install/smoke-phase16.mjs  Guarded disposable end-to-end harness
.env.example          Shared secrets template
global_config.example.yaml  Member roster template
INSTALLATION.md       Step-by-step first-time install instructions for an AI agent
MANAGER.md            Short manager guide / AGENTS.md basis (roster, delegation, gates, evidence)
TRAINING.md           On-demand manager workflow for training-enabled members
OPERATOR.md           Operator guide (install/upgrades/paths/proxy/export/SSH/stop/recovery/delete)
API.md                Shared API reference (auth, generation compare, tasks, per-member docs)
manager.sh            Export a verified committed generation as a read-only manager bundle
```

### Installed project layout (after first `./install.sh`)

On first run from a fresh checkout, `install.sh` moves all repository files and setup
inputs into `.factory/`, removes the clone's `.git/`, creates `.factory/.factory-home`,
and re-executes `.factory/install.sh`. The project root then contains only:

```text
<project-root>/
  AGENTS.md            # manager instructions (created in installation Step 10)
  .factory/            # factory home: everything factory-related
    install.sh team.sh stop.sh delete.sh emergency-stop.sh tools/ docker/ ui/ templates/ phases/ docs...
    .env global_config.yaml PROJECT.md flow.yaml how_to_work_with_tasks.md
    <instruction files, e.g. roles/*.md>
    members-map.yaml      # generated, generation + workflow_file pointer
    workflows/generation-<N>.yaml  # immutable full workflow copy matching map generation
    runtime/              # private installation id, applied state, lock, journal/operations
    nginx/conf.d/members.conf  # generated, mounted read-only as a directory
    ui-data/manifest.json + generations/<gen>/  # versioned sanitized UI snapshots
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
  Per-member image profiles: `default` uses `node:24-bookworm-slim`
  (`team-member:local`); `debian-full` uses `node:24-bookworm`
  (`team-member:debian-full`); `custom` builds an administrator recipe from
  `images/<name>/` extending either built-in profile. The built-in profiles share
  the same compiler stage, entrypoint and health check and stay lightweight when
  Playwright is disabled: Chromium system libraries are installed by the
  entrypoint only for `PLAYWRIGHT=1`, including when a preserved `/data` browser
  cache is reused after a profile change. All built-in profiles include the Docker
  CLI (`27.5.1`), Buildx (`0.19.0`) and Compose plugin (`2.32.4`); Docker daemon
  access is granted separately through `docker_access`.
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
  - `GET /api/v1/environment`, `GET /api/v1/containers`,
    `GET /api/v1/containers/:id/logs?tail=100` (read-only dedicated-engine
    views, bearer authenticated; disabled access returns a disabled state;
    bounded timeouts/refresh; container IDs must be 12-64 lowercase hex and
    tail is 1-500, default 100; log output is bounded to 64 KiB, redacted and
    treated as untrusted text; no raw inspect data, environment variables,
    arbitrary Docker/shell commands or dashboard Docker socket access)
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
  a PATH shim; `DOCKER_ACCESS=isolated` with explicit
  `DOCKER_HOST=unix:///run/factory-docker/docker.sock` explains the dedicated
  engine in the member system prompt and mounts only the route socket directory.
  Full env/API reference: `docker/team-member/README.md`.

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
  Member keys are route names matching `^[a-z0-9][a-z0-9-]*$`; `nginx` and `ui` are
  reserved (and generated companion names cannot collide).
  Supported member keys: `model`, `instruction_file`, `image`, `dockerfile`,
  `docker_access`, `resources`, `docker_resources`, `playwright`, `git_access`,
  `git_repo`, `git_ssh_key`, `git_ssh_key_file`.
  `image` is optional: omitted or `default` selects
  `node:24-bookworm-slim` / `team-member:local`, `debian-full` selects
  `node:24-bookworm` / `team-member:debian-full`, and `custom` requires
  `dockerfile`. Profile matching accepts only explicitly supported own names
  (inherited names such as `constructor`, `toString`, `__proto__` are rejected);
  unknown values fail validation with the member path before Docker changes.
  `docker_access` is optional: omitted or `disabled` starts no companion;
  `isolated` provisions a dedicated engine companion. Other values, including the
  future `vm`, fail validation with the member path.
  `resources` and `docker_resources` are optional mappings containing only positive
  `cpus` and/or positive size `memory` (`4g`, `512m`, or positive bytes); each key
  is independent. Unknown keys, invalid values and `docker_resources` on a member
  without `docker_access: isolated` are rejected with the member path. They map to
  outer container `--cpus`/`--memory` flags and are included in member/companion spec
  hashes so limit changes reconcile only the affected runtime.
  `dockerfile` is rejected unless `image: custom`; it must be a relative regular
  file inside a dedicated context directory under `images/<name>/` (absolute paths,
  traversal, and symlink escapes are rejected; secrets, member state and the project
  root stay outside the context). Custom recipes may extend either built-in parent;
  required local parents are prepared first, and each distinct recipe+context builds
  once under a stable collision-resistant `team-member:custom-<hash>` tag using
  Docker cache and its resulting image ID. Before replacing members, custom images
  are preflighted for the factory ENTRYPOINT executable (the actual first entrypoint
  element must be `/usr/local/bin/docker-entrypoint.sh`, not merely a basename match
  or an argument to another command), Docker HEALTHCHECK on `/health`,
  root-compatible USER, Node 24, Pi and required `/app` runtime files via inspect
  metadata plus a `docker run --rm --network none` probe with no credentials or host
  mounts. The administrator owns recipe/context trust; custom images receive member
  credentials at runtime and compatibility checks cannot establish trustworthiness.
  Unknown/extra keys are rejected. Relative paths resolve against the factory home
  (`.factory/`); instruction/key files must be regular files. Standard profiles do
  not require an `images/` directory.

Reconciliation is idempotent:

- One container `factory-<route>` per member on `factory-net`, no host ports.
- The installer resolves each distinct member image profile once (explicit
  `RUNTIME_IMAGE` build arg, local tag and image ID) and each distinct custom recipe
  and context once before replacing any member; built-in parent images are prepared
  first. Mixed-profile/custom teams build each required image once; custom images
  pass compatibility preflight before any member is removed or recreated, so a build
  or preflight failure leaves running members in place. Docker client tooling is a
  separate optional `INSTALL_DOCKER` layer: profiles used by at least one
  `docker_access: isolated` member (including custom-image parents) build with
  `INSTALL_DOCKER=1`; profiles used only by ordinary members omit the downloads and
  architecture check entirely. Members sharing a profile with different access
  settings share the one enabled build; access still comes only from the route
  socket/env. Every enabled image is probed without credentials, mounts or network
  for working `docker --version`, `docker buildx version` and `docker compose
  version` before any running member is replaced.
- `.factory/members/<route>/{workspace,data}` are created if missing and preserved.
  Paths that escape the factory home (including symlink escapes) are rejected.
- Containers are labeled `factory.managed=true` and `factory.installation=<id>` (plus
  `factory.role`/`factory.route`); members have `factory.role=member`
  and `factory.route=<route>` plus `factory.image=<id>`,
  `factory.image-profile=<profile>` and `factory.image-tag=<tag>`; UI
  `factory.role=ui`; nginx `factory.role=nginx`. Config/image profile/image
  ID/`PROJECT.md`/`how_to_work_with_tasks.md`/instruction hashes determine whether a
  container is kept, started, or recreated (preserving workspace, data, roles and
  lessons); changing one custom recipe rebuilds its image and updates only members
  using that changed image, while standard profiles and unchanged recipes stay
  running. Removed members have stale containers removed while their data dirs are
  kept.
- For each `docker_access: isolated` member the installer preflights container,
  member and route-network name ownership plus the required
  `docker:27.5.1-dind` image, creates `.factory/members/<route>/{docker-engine,docker-socket}`
  separately from member `/data`, ensures a labeled route network, starts/reuses one
  versioned privileged companion `factory-docker_<route>` with alias `docker`, and
  waits for a bounded `docker info` readiness probe over the route socket before
  creating the member. Each readiness subprocess receives a timeout bounded by the
  remaining deadline (so a hung `docker exec` probe cannot exceed it). The companion
  gets outer `--cpus`/`--memory` flags from `docker_resources` and passes route-specific
  daemon labels to `dockerd` (`--label=factory.managed=true`,
  `--label=factory.role=docker`, `--label=factory.route=<route>`). Members stay on
  `factory-net`, connect to the route network (reconciliation repairs a missing route
  network attachment after an interrupted connect), receive member `--cpus`/`--memory`
  flags from `resources`, `MEMBER_ROUTE`, `DOCKER_HOST=unix:///run/factory-docker/docker.sock`
  and only the route socket mount. Workers are stopped before their companion is
  stopped/replaced. Disabled or removed routes are reconciled by stopping the worker
  and removing only their companion, route network and socket while keeping
  data/engine directories and leaving other routes untouched. Companion spec hashes
  include image ID, mounts, network, socket and `docker_resources` so reruns are
  idempotent and image/config/limit changes recreate only the affected companion.
- A sanitized UI snapshot is written under `.factory/ui-data/` (install-time flow,
  factory `PROJECT.md`, sanitized member settings without git keys). Member config in
  the snapshot carries image profile, `docker_access`, `playwright`, Git capability
  metadata and optional `resources`/`docker_resources` limits; it never includes
  Dockerfile contents/paths, Docker host/socket paths, SSH keys or credentials.
  Member documents, live environment/engine status and on-demand container/log views
  on the Members page are fetched through the UI backend, not from the snapshot.
- `.factory/members-map.yaml`, immutable `.factory/workflows/generation-<N>.yaml`
  files and `.factory/nginx/conf.d/members.conf` are written atomically; the active nginx config
  directory is mounted read-only and staged/backup files stay outside it.
- `factory-ui` is started before nginx reload so Docker DNS resolves it.
- Install verifies Docker health, `/health` and authenticated `/status` through nginx
  for every member, and UI reachability (`/` and `/api/ui/config`). Never prints
  `PROVIDER_API_KEY`, `MEMBER_API_TOKEN`, or git keys.

### Gateway (`factory-nginx`)

- Image `nginx:1.27-alpine`, container `factory-nginx` on `factory-net`, host bind
  `127.0.0.1:9000:80`.
- Generated config `.factory/nginx/conf.d/members.conf` (directory mounted read-only
  at `/etc/nginx/conf.d`; routine apply replaces it atomically and reloads):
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
  `.factory/ui-data:/ui-data:ro`, env `MEMBER_API_TOKEN`, `UI_USER`, `UI_PASS`, `LESSON_REVIEW_KEY`, `TRAINING_UI_KEY`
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
    content on next open. Each card also shows one accessible **Training** switch
    (fresh members On, migrated pre-training members Off; unknown/unavailable
    during loading or outages, never an invented default) with compact review
    counts and an expandable lazy **Training history** (newest-first summaries,
    per-review detail with rationale, exact diff, evidence, publication status,
    later checks and reversal history, plus load-more controls). Applied changes
    offer **Undo** even with Training off; undo previews and confirms the specific
    reversal against the current live revision and preserves unrelated edits and
    approved critical lessons. Expanded rows survive status polling and manual
    refreshes; training text is rendered escaped, and mutation conflicts refresh
    state without overwriting unrelated work.
  - **Members environment** (inside each member card): shows static image profile
    (for example `Debian Full`), Docker capability/state (`Disabled` or
    `Isolated · Starting/Ready/Unavailable/Stale`), live running-container count,
    total container count and aggregate workload memory/CPU across all running
    containers in that member's dedicated engine. Workload limits are shown only
    when `docker_resources` specifies them and both values are explicitly labelled
    aggregate. Unknown usage is shown as `Unknown`. Compact responsive details stack
    on small screens. **View containers** loads a read-only container list on
    demand (name, short ID, state, status, max 100 displayed, no raw inspect or
    environment variables); **View logs** loads a bounded redacted tail (default
    100 lines, selectable up to 500, max 64 KiB) for a validated container ID on
    the selected member. Logs are rendered as escaped plain text in a `<pre>`
    block, never as HTML/Markdown, with a visible warning that project logs may
    contain sensitive application data. Load failures/timeouts are confined to the
    Docker panel and leave health, current tasks, queue data, documents and lessons
    usable. Image editing, workload controls and VM support remain outside this
    phase.
- Backend endpoints: `GET /health`, `GET /api/ui/config`,
  `GET /api/ui/status`, `GET /api/ui/members/:route/agents`,
  `GET /api/ui/members/:route/project`, `GET /api/ui/members/:route/tasks-guide`,
  `GET /api/ui/members/:route/environment`,
  `GET /api/ui/members/:route/containers`,
  `GET /api/ui/members/:route/containers/:id/logs?tail=100`, and the training
  proxy: `GET /api/ui/members/:route/training`,
  `GET /api/ui/members/:route/training/history`,
  `GET /api/ui/members/:route/training/history/:review_id`,
  `PUT /api/ui/members/:route/training`,
  `POST /api/ui/members/:route/training/history/:review_id/undo`, and
  `GET /api/ui/members/:route/tasks/:task_id` (on-demand source task summary).
  Training reads use the member bearer; toggle/undo require the same-origin JSON
  `X-Training-UI: 1` dashboard request and are forwarded with the server-derived
  route-scoped `X-Training-UI-Key` (also included in response redaction).
  Upstream response streams are byte-capped while reading and oversized bodies
  are cancelled. Responses are validated field-by-field and sanitized so secrets,
  raw member errors, raw task messages/errors/logs, full document contents and
  manager review submission are never exposed to the browser. Source task
  summaries expose only ID/status/timings, outcome and a short redacted report
  summary after verifying the task ID and member route.
  The document endpoints fetch live `GET /v1/<route>/files/...` from the member
  through nginx with backend-only `MEMBER_API_TOKEN`, a bounded timeout, and JSON
  error mapping (`404` unknown route/missing doc, `502` upstream unavailable,
  `504` timeout) with no snapshot fallback and no token/secret leakage.
  Environment/container/log endpoints are route-checked against the snapshot and
  proxy to authenticated member APIs `/v1/<route>/environment`,
  `/v1/<route>/containers` and `/v1/<route>/containers/:id/logs` with the same
  bounded timeout/error mapping; container IDs must be 12-64 lowercase hex, tail
  must be 1-500 (default 100), and known UI/member secrets are redacted again in
  proxied log content. The browser never receives the member token, Docker socket
  or arbitrary Docker command interface.
- Status poller: immediate poll at startup (with retry while nginx starts), then every
  60s (default; `UI_POLL_INTERVAL_MS` env can override) without overlapping polls.
  Calls members through nginx with `Authorization: Bearer $MEMBER_API_TOKEN` and a
  5s timeout; caches results. Health/status and (for isolated members only)
  `/environment` are fetched in parallel with independent normalization so a slow
  or failed engine query never replaces member health; a previously successful
  environment result is retained as `stale` after a failed refresh, and disabled
  members make no environment request. Browser polls `/api/ui/status` every 60s
  plus manual refresh.
- Static UI data is a deployment snapshot: editing `.factory/flow.yaml`,
  `.factory/PROJECT.md`, `.factory/global_config.yaml`, or role instructions does
  **not** update the UI snapshot (config/Flow page) live; rerun
  `.factory/install.sh` to regenerate `.factory/ui-data` and recreate `factory-ui`
  if its snapshot or image changed. Image profile, Docker access capability,
  configured resource/workload limits, Playwright/Git flags and member route are
  static snapshot values. Member health/status, task/queue data, Docker engine
  state, container counts, aggregate workload memory/CPU and the on-demand
  container/log details refresh live from member APIs (environment collection is
  cached briefly in the member; status polls every 60s; container list and log
  tails are fetched when requested). Member documents load live per member via the
  document endpoints; per-member document API edits are visible on Refresh without
  redeploying.
- Installer verifies UI health by checking unauthenticated `/ui/` and
  `/api/ui/config` return 401 and Basic-auth requests return 200; `/health` remains
  unauthenticated for Docker healthchecks.
- UI login uses HTTP Basic auth. Lesson reviews, the per-member training toggle and
  applied-change undo are the only UI mutations; training decisions remain a manager-only
  API action. No
  `.env`, provider key, `MEMBER_API_TOKEN`, `UI_PASS`, or git keys are mounted into
  the snapshot or returned to the browser.

### Member environment views and privacy

- Docker state labels: `disabled` (no `docker_access: isolated` grant; no member API
  engine query), `starting` (socket missing or daemon not yet ready/reachable),
  `ready` (identity verified and read-only query succeeded), `unavailable`
  (identity mismatch, query failure or timeout) and `stale` (last successful
  environment data retained after a later failed refresh). The member engine label
  identity (`factory.managed=true`, `factory.role=docker`,
  `factory.route=<route>`) must verify before any environment/container/log query.
- Member environment API uses asynchronous, timeout-bounded read-only Docker
  commands (`info`, `ps`, `stats --no-stream`, `logs --tail`) against only the
  configured route Unix socket; there is no `inspect`, env dump, shell, arbitrary
  Docker command, container start/stop/exec, or destructive/prune operation. The
  member caches successful summaries for `DOCKER_ENVIRONMENT_REFRESH_MS` (default
  10s) with a per-query deadline `DOCKER_ENVIRONMENT_TIMEOUT_MS` (default 3s).
  Workload memory is the sum of running containers' memory usage bytes and CPU
  cores are the sum of their CPU percentages / 100; limits come from snapshot
  `docker_resources` and are omitted when unset.
- Log output is untrusted text: the member redacts its configured secrets (API
  token, provider key, Git key, review hash and known environment secrets), strips
  control characters/NUL, truncates to the last 64 KiB and returns JSON; the UI
  proxy validates container IDs/route/tail and redacts its own known secrets again.
  The frontend renders the result only as React text inside a `<pre>` element (never
  `dangerouslySetInnerHTML`, HTML or Markdown) and warns that project logs may
  contain sensitive application data. Raw inspect data, container environment
  variables, Dockerfile contents, host paths and Docker sockets are never returned
  to the dashboard.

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

### Training review credentials

Training decisions use a separate credential pair generated by the installer
outside every member mount: `.factory/members/.training-manager-key` and
`.factory/members/.training-ui-key` (both mode `0600`). Members receive only
`TRAINING_MANAGER_HASH = sha256(TRAINING_MANAGER_KEY)` and
`TRAINING_UI_HASH = sha256(HMAC-SHA256(TRAINING_UI_KEY, route))`; only the UI
container receives `TRAINING_UI_KEY`. `POST /v1/<route>/tasks/<id>/review`
requires the ordinary bearer plus `X-Training-Manager-Key`; `PUT
/v1/<route>/training` and `POST /v1/<route>/training/history/<id>/undo`
require the ordinary bearer plus the route-scoped `X-Training-UI-Key`. Manager
keys are never accepted on lesson endpoints and the manager never receives UI
or lesson secrets. The two training keys are persisted across restarts,
installs, upgrades and team applies; member and UI spec hashes include the
verification material so key rotation with an explicit `install.sh` updates
containers without resetting member databases or training toggles. Task shells
strip the hash/key env names; redaction includes the raw secrets; exported
manager bundles contain only explicit docs/roster/workflow files.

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
- `MANAGER.md`: short manager guide and basis for the manager's `AGENTS.md`
  (bundle/context, roster discovery, generation check/stale-delegation stop,
  delegation, task status, human gates/human-owned stages, evidence, verification,
  escalation, task tracking/external communication, Git commit handoff).
- `TRAINING.md` contains the review workflow and request examples. The manager
  checks the live setting per route and reads the guide only when enabled.
  Checking the exported file hash does not require adding its text to the prompt.
- `OPERATOR.md`: operator guide for installation, upgrades, host paths,
  proxy/HTTPS setup, manager bundle export/refresh, token/SSH handoff, stop,
  recovery and deletion. `API.md`: shared API reference (auth, generation
  compare endpoint, task lifecycle/status/idempotency, three per-member document
  endpoints with `If-Match` revision conflicts, pointer/lesson rules, limits).
- `templates/manager-AGENTS.md`: short local manager template based on
  `MANAGER.md`; paths reference the factory home `.factory/`; ends with
  `Please read how to work with tasks here: .factory/how_to_work_with_tasks.md`
  followed by final line `Project details are available in .factory/PROJECT.md`.
- Separate-host manager export (Phase 18): `.factory/manager.sh export
  [--base-url https://...] --output DIR` acquires the writer lock, refuses
  pending operations/mixed generations, verifies `members-map.yaml` and
  `workflows/generation-<N>.yaml` against applied hashes, reads an explicit
  allowlist (`manifest.json`, manager-facing `members-map.yaml` without local
  path fields, referenced workflow, `PROJECT.md`,
  `how_to_work_with_tasks.md`, `MANAGER.md`, `API.md`, `TRAINING.md`), and keeps manager
  `AGENTS.md` outside the refreshable directory. It never copies `.env`,
  provider/UI/SSH/review keys, runtime state, roles or member data. Output path
  validation rejects symlinks in any component (including missing nested
  outputs), outputs inside or containing the factory home, an `AGENTS.md`
  target directory, and non-empty targets unless they are verified prior
  bundles with the exact allowlisted paths, matching byte sizes/SHA-256 and no
  extra/edited/missing files or symlinks; verification is rechecked immediately
  before publishing. Staging/bundle directories use `0700` and files `0600`.
  Staged files and `manifest.json` are fsynced in an exact private sibling
  staging directory; new targets use an atomic rename, while existing empty
  targets or refreshes of a verified prior bundle use an atomic directory
  exchange (`mv --exchange` / `renameat2`) so there is no missing-output window
  on interruption. Failures
  clean only that invocation's exact staging path; unrelated sibling
  `.stage-*`/`.backup-*` names are never scanned, renamed or removed. Exported
  `manifest.json` records generation, base URL, workflow/map hashes and each
  file's path/size/SHA-256; managers verify exported files against those hashes
  and compare generation with authenticated `GET /api/manager/generation`
  (Bearer `MEMBER_API_TOKEN`). Remote managers compare with `manifest.json`;
  local managers compare with the committed `.factory/members-map.yaml` and
  referenced workflow hashes. The endpoint reads `ui-data/generation.json`,
  which apply invalidates after journaling/backups before published
  route/workflow changes (returning `503` during cutover) and publishes only
  after `runtime/applied.json` is saved/verified; rollback/recovery restores old
  metadata and post-commit metadata write failures stay recoverable committed
  state (`exit 3` pending journal, recovery republishes). A mismatch stops stale
  delegation until the bundle is refreshed and the new workflow re-read;
  successful `team.sh apply` prints the refresh reminder. The committed host
  map keeps the loopback gateway URL; public HTTPS applies only to the exported
  roster. During in-place upgrades, old generated nginx configs whose hash
  differs from the current generator (for example pre-Phase-18 c271d72
  configs lacking `/api/manager/generation`) are detected by the planner and
  refreshed/reloaded during migration.
- `templates/flow.yaml`: workflow template. Every stage requires `owner: member`
  (with `member: <route>`) or `owner: human` (no `member`); `gate: human` is an
  approval checkpoint, separate from ownership.
- `templates/PROJECT.md`: mandatory project-wide description/rules copied to
  `PROJECT.md` before install (moves to `.factory/PROJECT.md` after install).
  Member-specific duties stay in role instruction files; workflow stays in
  `.factory/flow.yaml`; secrets stay in `.factory/.env`.
- `.factory/members-map.yaml` (generated): gateway base URL, `auth_env`, member route
  → docker name/base path/instruction file/model/image profile (`default`,
  `debian-full`, or `custom`)/`docker_access` (`disabled` or `isolated`)/playwright
  metadata. The sanitized UI snapshot carries the same profile name and never
  includes Dockerfile contents, host Dockerfile paths, or credentials.

## Dedicated Docker engines (`docker_access`)

- Optional per-member `docker_access: isolated` grants a trusted QA member its own
  Docker engine. `disabled` is the default; validation accepts only `disabled` and
  `isolated` and rejects other values such as `vm`.
- Each enabled route gets one companion `factory-docker_<route>` (underscore makes
  the name collision-safe against `factory-<route>` member names), labeled
  `factory.managed=true`, `factory.role=docker`, `factory.route=<route>`,
  `factory.spec-hash`, `factory.image` and `factory.image-tag`. It runs the
  versioned image `docker:27.5.1-dind` with `dockerd --host=unix:///run/factory-docker/docker.sock`,
  a separate engine data directory mounted at `/var/lib/docker`, and no TCP
  listener (`--host` is Unix-only, no 2375/2376). It has no outer host ports and is
  attached only to the route network `factory-docker-net_<route>` with network
  alias `docker`.
- The companion mounts only the member workspace at `/workspace` (same host
  `members/<route>/workspace` source as the member), its own engine data and the
  route socket directory. Member `/data`, role/seed mounts, `.env`, API keys and SSH
  keys are never mounted into it. Members receive only the route socket directory at
  `/run/factory-docker` and explicit
  `DOCKER_HOST=unix:///run/factory-docker/docker.sock`; they are never privileged
  and never mount the host Docker socket.
- Members stay on `factory-net` and are also connected to their route network. A
  Compose project publishing port 3000 inside the dedicated engine is reachable at
  `http://docker:3000` from that member. Bind-mount project files from `/workspace`
  so paths resolve identically in both containers. Provide project-specific
  environment values from files/variables in the workspace; do not put member
  secrets in Compose interpolation or image build arguments.
- Resource limits are optional and independent: `resources` applies `--cpus` and
  `--memory` to the member; `docker_resources` applies them to the companion and is
  rejected when Docker access is disabled. Outer limits are enforced by the host
  Docker daemon. Inside the engine, nested workloads must request their own limits
  (for example Compose `deploy.resources.limits` or `docker run --cpus --memory`);
  verify on the target host with outer `docker inspect --format
  '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}'`, inner `docker inspect` for
  nested workloads, and `docker stats` comparing nested aggregate use with the
  companion limit. The companion limit bounds all nested workloads and builds on
  that route.
- Task lifecycle and cleanup: the worker assigns a valid unique Compose project name
  (`factory-<route>-<task-id>`) per task and injects `COMPOSE_PROJECT_NAME`, plus
  `DOCKER_HOST` for isolated members, into the Pi `bash` tool's spawn environment;
  `DOCKER_CONTEXT` is stripped from task shells and from internal lifecycle Docker
  CLI environments so the private route socket cannot be overridden by a host/context
  setting. Provider/API/Git-key/review variables (and secret-like env names) are
  stripped from the task shell while the member server process keeps its own
  model/Git credentials and Git configuration. Before claiming work the worker
  verifies the inner daemon identity on the expected Unix socket using
  `docker info --format '{{.ServerVersion}}|{{json .Labels}}'`: `.Labels` is a JSON
  string array (for example `["factory.managed=true","factory.role=docker","factory.route=<route>"]`),
  and exact `factory.managed=true`, `factory.role=docker` and `factory.route=<route>`
  values are required. Missing, object-shaped, malformed, conflicting or mismatched
  labels fail verification before any destructive cleanup command runs; a missing
  socket, wrong route, timed-out/unready daemon or cleanup failure blocks new work
  and is logged. After
  success, failure, cancellation, shutdown or crash restart it collects bounded
  redacted failure diagnostics (container status plus log tails) before removing all
  containers (`docker rm -f -v`), volumes and non-builtin networks inside that
  dedicated engine. Since the engine is per-route and disposable, this also removes
  standalone containers and overridden Compose project names while preserving
  `/workspace`, `/data`, images and build cache; no host-wide or daemon-wide prune is
  ever issued. Cleanup failures are surfaced in logs and task error text; cancelled
  tasks remain `cancelled` and interrupted tasks remain `interrupted` with the
  cleanup error attached, and successful tasks become `failed` if their cleanup fails.
  Crash recovery runs the same verification/cleanup startup step before accepting
  queued work.
- **Trust boundary:** only the companion requires privileged mode. A dedicated
  daemon separates project resources, sockets and engine data between routes, but it
  shares the host kernel and **cannot safely contain hostile workloads**. This mode
  is for trusted local projects on trusted hosts only; enable it only with explicit
  operator approval and never expose it to untrusted Compose files or images.
- Installer preflight checks member/companion/route-network name ownership and the
  required companion image before mutations. Startup waits for a bounded readiness
  probe (`FACTORY_INSTALL_DOCKER_READY_TIMEOUT_MS`, default 60s) that runs
  `docker info --format '{{.ServerVersion}}'` over the route socket; both the
  container inspect and exec probes are bounded by the remaining deadline (a hung
  probe cannot exceed it). Failures stop installation before relying on the engine.
  Smoke-test inner identity verification uses the same string-array `.Labels` shape
  and refuses destructive inner cleanup when the engine identity is unverified. Reconciling an unchanged route is idempotent; disabling or removing a
  route cleans up only its companion, route network and socket and preserves its
  engine data directory. Ordinary members without `docker_access: isolated` start
  with no companion, route network or socket.

Local verification procedure:

```bash
# Fast unit/config/fixture tests (no Docker daemon or privileged container needed)
node --test tools/install/*.test.mjs
(cd docker/team-member && npm run build && npm test)
(cd ui && npm test && npm run build)

# Optional disposable privileged smoke test: requires explicit operator approval.
# Builds only temporary names/networks/containers, exercises a two-service Compose
# project with a bind mount and HTTP via http://docker:3000, checks daemon identity,
# CPU/memory limits (outer companion and nested workload), stale/standalone/overridden
# workload cleanup, image/build-cache retention, and two consecutive tasks publishing
# port 3000 without collisions. Cleans up its own resources. Never run it on a shared
# installation without approval.
docker build --build-arg INSTALL_DOCKER=1 -t team-member:local docker/team-member
FACTORY_DOCKER_SMOKE_APPROVE=1 node tools/install/docker-smoke.mjs
```

The smoke script refuses to run without `FACTORY_DOCKER_SMOKE_APPROVE=1`. It creates
a unique disposable companion (`--cpus 2 --memory 2g`) with the route daemon labels,
a client container, network and temp workspace; it verifies limits, identity,
cleanup order (containers, volumes, networks; preserving the built image cache),
and same-port reuse across two tasks. In `finally` it removes inner workloads and
outer containers with `rm -f -v` (including anonymous volumes), deletes only its own
outer network and temp directory, and never runs host-wide prune commands.
Cancellation is covered by member unit tests and can be checked manually by starting
a long task, cancelling it, and confirming the inner `ps`/`volume`/`network` lists are
clean with the next task able to publish the same port.

## Routine team lifecycle (Phase 16)

Phase 16 extends the same installer code and Docker client with `.factory/team.sh
plan|apply|recover`, sharing member comparison/execution code with `install.sh`.

### State, identity and locking (`tools/install/state.mjs`)

- `.factory/runtime/` is a private directory outside member/UI mounts, operator-only
  (`0700`) with private files mode `0600`, written atomically.
- `installation-id` is a stable random identifier created by setup. New gateway, UI,
  member, companion and network resources carry `factory.installation=<id>` in
  addition to existing role/route/management labels. Legacy members verified during
  migration may be recorded by container ID until their next required replacement.
- `applied.json` (schema version 1) records generation, shared configuration
  fingerprints (hashes, never secret values), pinned profile/recipe image IDs, active
  routes and owned container IDs, runtime fingerprints/safe summaries, host and live
  role digests, retired route records (last digests and retained paths) and generated
  output revisions/generations.
- `pending.json` + `operations/<operation-id>/` hold the operation ID, phase,
  expected IDs, affected routes, journaled rollback references and pending-only role
  backups. Raw Docker inspect output, environment values, tokens, private keys and
  task content are never persisted there. Backups are removed after successful
  cleanup.
- `install.lock` serializes install, apply, recovery and deletion. It records PID,
  hostname, process start time, owner/operation and a random token; stale locks are
  detected by verifying process liveness/start time rather than age, and release only
  removes a lock with the matching token. A second writer fails with active-operation
  and recovery guidance. Preview reports an in-progress operation without writing.

### Planner and action selection (`tools/install/plan.mjs`, `role.mjs`)

`planTeam()` validates the complete desired team before any mutation: strict YAML,
route reservation/collisions (`nginx`, `ui`, generated companion names), readable
role files, canonical role validation (line endings, recognized pointer lines, valid
managed lesson block, malformed markers, UTF-8/NUL/empty/256 KiB limits), unique flow
stage IDs, owner/member semantics and explicit transition targets, and path/symlink
escape checks. It inspects actual Docker state read-only, verifies ownership labels,
expected names, network attachment, canonical mount sources and expected IDs, and
uses side-effect-free member lifecycle/role reads (HTTP GET with local-control
fallback) so preview never creates a Pi session or writes state.

Runtime comparison shares `computeMemberSpecHash` with the installer: effective
environment, mounts, image identity/profile and capabilities are included while role
file **contents** are excluded (its bind source path and key-file contents remain
sensitive). Unchanged profiles stay pinned by image ID (a moved mutable tag cannot
change running/new members sharing that profile); newly requested profiles/changed
custom recipes are built once in apply preflight before draining and launched by
resolved ID. Shared provider/credential/review-key/seed/UI-source changes are
reported with all affected routes and blocked for explicit installer handling.

Role decisions use the last committed host/live digests: equal roles skip writes;
host unchanged + live differs preserves and displays the live override; host changed
with live still at the previous host applies host text during drain; host changed
with a distinct override (or no baseline with differing copies) blocks with
`--role-source <route>=file|live`; lessons/pointer-only changes leave the role alone.
`--restore` is required to reuse a retired identity and checks retained directories,
unfinished task counts and retained role digests; preview marks live verification
pending. Retiring a route still referenced by a workflow stage blocks with the stage
ID before Docker changes.

`formatPlan` prints stable route-sorted rows with action/reason/workload/retained
data/shared service actions (`gateway`, `manager`, `dashboard`), warnings, blockers,
explicit `No changes.` and effective drain timeout diagnostics.

### Apply sequence, rollback and recovery (`tools/install/apply.mjs`)

An apply is an ordered journaled state machine:

1. **Preflight**: acquire lock, verify no pending journal, recompute/print plan,
   build/resolve needed images, recheck input fingerprints after builds, save
   previous generated outputs and journal intent.
2. **Stage**: create only needed dirs/networks/engines and canonical held candidates
   (`FACTORY_START_HELD_OPERATION=<op>`); wait health and local held control before
   routing. Staged additions stay out of manager/gateway/UI.
3. **Drain**: start drain only on affected members, wait for all to reach zero
   queued/running, then hold. Accepted tasks keep running; no task is cancelled.
   Timeout (`--drain-timeout`, default 300s) resumes every held/draining route under
   the operation, preserves tasks/assignments, removes staged additions, preserves
   new user data/staged marker and reports blocking route/task/queued count.
   Unreachable members leave the journal pending (`3`) rather than guessing.
4. **Cutover**: gateway enters retryable `503` maintenance only for replacement routes
   and withdraws retiring routes; old members stop gracefully, are verified stopped
   and renamed to unique rollback names; engines are started before replacement
   workers and stopped after old workers; new members start under canonical names
   with original mounts and held admission. Retiring members finalize `retired`
   lifecycle state before container removal.
5. **Verify**: local candidate probes check Docker health, model/provider/requested
   model, tool flags, Playwright readiness, engine readiness, actual image ID/labels,
   role digest and exact pointer/lesson structure. Document changes are applied once
   with conditional `If-Match`; previous role backups let rollback refuse to overwrite
   a later edit. A failed restore leaves the identity retired.
6. **Publish**: validate staged nginx config with `nginx -t` in network/mount context,
   atomically replace `nginx/conf.d/members.conf`, reload nginx and verify fresh
   connections/auth/public health/retired-route absence; publish
   immutable full generation `.factory/workflows/generation-<N>.yaml` before `members-map.yaml`; switch UI manifest to a new
   versioned generation and verify `/api/ui/config` generation/route set/auth.
   Text-only role updates avoid gateway reloads.
7. **Commit & resume**: atomically advance `applied.json` generation and verify
   it, then publish `ui-data/generation.json` only for that committed state
   (failure to write it after commit keeps the pending journal for recovery and
   returns `exit 3`, never rolling back committed state), then resume surviving
   held members, verify ready admission, remove old/retired/obsolete containers
   by verified ID/ownership, clean companion/network/socket resources
   (preserving engine cache), remove staged markers/backups/journal last. Once
   the rollback journal/backups are durable and before published route/workflow
   changes begin, `generation.json` is invalidated so the authenticated
   generation endpoint returns `503` during cutover; rollback and recovery
   restore the previous committed metadata.

Failures before commit restore previous names/containers/engines, conditionally
restore roles, restore and revalidate generated outputs/gateway/manager/UI, resume
drained routes and clean staged resources (exit `1`, or `3` if ambiguity remains with
journal preserved). Failures after commit finish resume/cleanup for the committed
generation and never revert a member that may have accepted work; incomplete
cleanup keeps the journal for `.factory/team.sh recover` (second recovery no-op).
`recoverTeam()` reads `applied.json` generation to decide rollback vs post-commit
finish and inspects actual IDs/state before each step; manual recovery guidance covers
lost containers or incompatible data migrations (documented in INSTALLATION.md).

### Gateway, manager and dashboard publishing

- Gateway mounts `.factory/nginx/conf.d` read-only as `/etc/nginx/conf.d` (not a
  single file), so atomic replacement of `members.conf` is visible. Staged configs
  and operation backups stay outside the active include pattern. Config values for
  runtime/settings are separate from route generation; upstream replacement always
  triggers validation/reload even when route text is unchanged. Existing auth
  forwarding, 180s long-poll timeouts and loopback-only exposure are preserved.
- `.factory/members-map.yaml` includes `generation` and `workflow_file:
  workflows/generation-<N>.yaml`; the complete raw published workflow (all original fields/comments/human gates)
  is staged before the map atomically switches. The manager template instructs
  rereading the map before assignments, following the published workflow copy, using
  live document GETs, honoring `member_draining` with `Retry-After` and retrying only
  with the same idempotency key if the assignment remains valid, never rerouting
  automatically or assigning human stages, and replacing stale manual roster tables.
- UI snapshots are complete sanitized generations under `ui-data/generations/<gen>/`
  switched by `ui-data/manifest.json` (schema version 2 with snapshot hash,
  generation, file list and manifest revision). `ui/server/snapshot.mjs` validates
  paths/files/hash/revision before loading; `ui/server/runtime.mjs` reloads new
  manifests on requests and periodically, swapping snapshot and `StatusPoller`
  together, stopping the old poller, discarding late responses and keeping the
  previous pair/logging on invalid snapshots. `/api/ui/config` exposes snapshot
  generation/revision; member status includes `admission_state`; Members shows
  draining/held/unavailable states separately; retired route document/lesson/status
  endpoints return 404.

### In-place upgrades (`upgrade.sh`, `tools/install/upgrade*.mjs`, `source.mjs`)

`upgrade.sh` stages the pinned release (`release-manifest.json` verified against
explicit managed release paths/modes/hashes; unsafe paths and symlink escapes
rejected) and its installer dependencies in a temp directory outside the target
before importing the staged upgrader. `source.mjs` owns release/installed source
manifests, content digests, known-release hashes and private source capture
before first-install Git removal. `upgrade.mjs` provides read-only preview
(unknown/pre-manifest versions, local modifications, source/image/service
changes, migration preview, downtime/conflicts) and journaled apply: writer
lock, plan recheck, source backups, source/manifest switch, existing installer
migration or bootstrap retry, and revision commit. `runtime/upgrade-pending.json`
plus `runtime/upgrade/<operation-id>/` hold original source backups; pre-commit
recovery restores source (and uses installer recovery for pending operations),
while committed or migration-verified recovery finishes cleanup without
reverting committed work. `runtime/source-manifest.json` records installed
source; `runtime/applied.json.appliedRevision` records last successfully applied
source and is preserved by routine team applies. Fresh installs capture the
release identity/commit and content digest before relocation removes `.git`.

### Separate-host manager export and guides (Phase 18)

`manager.sh` resolves the installed factory home and runs `tools/install/manager.mjs`
without requiring Docker or `.env`; `exportManagerBundle()` validates an explicit
base URL (loopback default, public HTTPS only, no credentials/query/fragment),
refuses outputs inside or containing the factory home, symlinks in any output
path component (including missing nested outputs), customized `AGENTS.md`
directories, non-empty non-bundle targets and unverified/tampered prior bundles,
checks pending journals/lock, then verifies one committed generation against
`runtime/applied.json` hashes before writing the allowlisted bundle. Prior bundle
verification requires the exact allowed path set, intact byte sizes/SHA-256 and
no extra files or symlinks, and is rechecked immediately before publish. Staging
and bundle directories are `0700` with files `0600`; staged files and manifest are
fsynced in one exact private sibling temp directory. New outputs publish via
atomic rename; existing empty outputs or refreshing an existing verified bundle
use atomic directory exchange (`mv --exchange`/`renameat2`), avoiding any
missing-output window on
interruption; failures clean only the exact staging path and never scan or delete
unrelated prefix-matched sibling artifacts. `GET /api/manager/generation` is
served by the UI backend with bearer-token auth (not UI Basic auth), proxied by
nginx, and reads `ui-data/generation.json` written from verified applied state on
install/apply/recovery; apply invalidates it after journaling/backups before
cutover changes and rollback/recovery restores old metadata. `MANAGER.md`,
`TRAINING.md`, `OPERATOR.md`, `API.md` and `manager.sh` are in the explicit managed release list
so in-place upgrades ship them; project-root `AGENTS.md` stays preserved.
Acceptance tests cover a separate manager directory with no factory home or
Docker, authenticated task/document interaction through a gateway,
workflow/route replacement with stale-delegation stop and refreshed human-gate
observation, host map/instruction preservation, secret exclusion, symlink/ancestor/
unrelated-directory/tampered-bundle rejection, interrupted export/crashes, concurrent
operations, live-generation cutover/rollback/recovery through the real UI handler,
c271d72 nginx refresh and local default URL flow.

### Migration, stop and delete updates

`.factory/install.sh --plan` previews migration without building images: ownership
verification, required restarts, one-time maintenance downtime for legacy members
that cannot enforce admission, gateway directory-mount/UI upgrades, legacy adoption
notes and per-route role conflicts (`--role-source`/`--restore`). Actual migration
keeps the review key/state, quiesces work before replacing legacy members, upgrades
only components needing new images/mounts, records verified legacy IDs without
forced fleet recreation just for hash/label format changes, and commits baselines so
unchanged reinstall/apply is a no-op.

`stop.sh` and `delete.sh` resolve the original factory home and fail closed unless
`.factory-home`, a valid `runtime/installation-id` and matching
`runtime/applied.json` exist. They filter by the recorded `factory.installation`
(including staged/rollback resources and verified legacy container/network IDs) and
verify each owned container's labels, name/route/role, mounts and network before
mutating. Stop writes `runtime/emergency-stop.json`, fences a verified active writer
by PID plus `/proc` start time (never signaling a reused unrelated PID or crossing
hosts), preserves the journal/recovery point, and plan/apply/recover refuse until an
explicit `.factory/install.sh` restart. Delete acquires the shared exclusive lock,
checks pending/operation artifacts under it, verifies owned route networks and
`factory-net` before clearing files, removes networks by verified ID, and aborts
before deleting data on unverified/failed network cleanup while preserving unrelated
containers/networks/images and inputs. The installed `.factory/emergency-stop.sh`
embeds the absolute factory home so a copied launcher still targets only that
installation.

### Scripts and installer hardening (review follow-up)

- `stop.sh`/`delete.sh` are thin wrappers around `tools/install/script-ops.mjs`;
  they resolve an installed `.factory-home` and require a valid
  `runtime/installation-id` plus matching `runtime/applied.json`; missing identity,
  malformed state, foreign/unverified names, labels, canonical mounts, networks or
  unreadable locks fail closed before Docker/file mutations. Verified legacy
  container IDs recorded in applied state and staged/rollback resources are included;
  `delete.sh` acquires the shared lock, checks pending/operation artifacts under it,
  verifies route networks and `factory-net` ownership (including a recorded legacy
  network ID), removes verified networks by ID, and aborts before data deletion on
  unverified/failed network cleanup while preserving unrelated containers/networks/
  images and inputs. `stop.sh` signals only a PID whose recorded `/proc` start time
  still matches (reused PIDs and cross-host locks are never signaled), leaves the
  journal/recovery point intact and writes the emergency marker. The installed
  `.factory/emergency-stop.sh` embeds the absolute factory home and is refreshed
  after successful upgrades so a copied launcher targets only that installation.
- `tools/install/ownership.mjs` centralizes installation identity/mount/network/ID
  verification for services, members, companions and legacy foundations
  (`.factory-home` + published `members-map.yaml` + `factory-net`), rejecting foreign
  or misidentified resources and mismatched networks even on fresh setup. Actual
  upgrades in `install.mjs` use `runInstallUpgrade` with the shared planner/executor,
  journal, role-source resolution, image/companion preflight, legacy maintenance
  quiescence (strict status parsing rejects failed/unverifiable or contradictory
  counts and restores previous routes without stopping busy workers), and explicit
  installer restart of stopped verified resources in dependency order: engines,
  workers, UI, then gateway, waiting for readiness before querying clients and
  clearing the emergency marker only after verified success including no-op. Service
  swaps are journaled (intent, previous/new IDs, rollback names and file backups)
  before the first Docker/file mutation; partial failures and crashes are recovered
  by `team.sh recover` before or after commit, verified replacement IDs are rechecked
  before removal, and unverified replacements are never removed. Pending legacy
  roster additions/removals stay separate from migration. `install.sh --plan`
  performs no relocation, Git removal, dependency installation or state writes.
  `runFreshInstallation` and `runInstallUpgrade` are injectable for fake-Docker
  execution tests; entrypoint SSH key provisioning tracks factory-managed keys with
  a digest marker, archives stale keys instead of reusing them, and never erases
  user-modified files.
- `phase16-review.test.mjs` is the permanent regression suite for strict legacy status
  parsing/quiescence rollback, foreign/misidentified service/network/mount rejection
  (including fresh setup), stopped-factory restart order and marker verification,
  stopped pending pre/post-commit recovery, journaled service swap failure/crash
  recovery and unverified-replacement refusal.
- `phase16-entrypoint.test.mjs` verifies stale factory SSH key archival/no-reuse and
  preservation of user-modified keys.
- `ui/test/lifecycle-ui.test.mjs` covers versioned manifest validation, atomic
  snapshot+poller swap, stale/invalid manifest fallback, retired member endpoints and
  authorization. `tools/install/smoke-phase16.mjs` is the guarded disposable E2E
  harness (`--check` fails closed unless disposable Docker settings are provided;
  rejects default `/var/run/docker.sock` + `/run/docker.sock` aliases/realpaths and
  `DOCKER_CONTEXT` overrides) covering install/lesson/document override,
  add-while-busy and wait continuity, role-only drain with racing submission,
  combined role+Playwright replacement, workflow-blocked/busy retirement and
  restore, failed readiness, document conflict, drain timeout, killed-apply
  recovery, no-op repeat and cleanup. The mock provider model file is supplied
  through the disposable copied entrypoint/image before first worker initialization,
  and dashboard lesson review uses Basic auth without the member bearer token.

## Stop

Run from the project root:

```bash
.factory/stop.sh
```

Stops all containers belonging to the identified installation gracefully (`docker
stop --time 30`): nginx first, then UI, member workers (including staged/rollback
containers), and finally dedicated engine companions. Engine cache under
`members/<route>/docker-engine/` is retained. It only stops containers; it never
removes containers, images, volumes, `factory-net`, route networks, state under
`.factory/` (members, nginx config, `ui-data`, `members-map.yaml`, `runtime/`),
inputs/config/source under `.factory/`, or root `AGENTS.md`.
Unrelated containers and other installations are untouched. It signals any active
apply writer, preserves the journal/recovery point and writes
`runtime/emergency-stop.json`. Idempotent; continues on failures and exits non-zero
if any stop fails; fails clearly if Docker is unavailable. Plan/apply/recover refuse
after an emergency stop until an explicit `.factory/install.sh` run starts the
existing containers again and preserves workspace/`/data`.

## Delete

Run from the project root to tear down containers and factory runtime state:

```bash
.factory/delete.sh
```

Requires Docker reachable and refuses if an unresolved apply journal exists or an
active writer holds the lock; if not, fails non-zero without deleting files. Stops
this installation's containers gracefully (nginx first, then UI, member workers, and
finally dedicated engine companions), then removes owned containers labeled
`factory.installation=<id>` / `factory.managed=true` with `docker rm -f -v`
(including companions, staged/rollback containers, recorded legacy IDs, anonymous
volumes and inner engine data via the deleted engine directory). If any owned
container cannot be removed, aborts before deleting data and exits non-zero. Removes
owned route networks labeled `factory.managed=true`/`factory.role=docker-network`
(for this installation when identified) and `factory-net` when present (fails if in
use by unrelated containers; never removes unrelated containers/networks). Deletes
only the runtime state inside `.factory/`:

- `.factory/members/` (member workspaces, SQLite/Pi sessions, per-container
  document copies under `/data/docs` and `/data/pi-agent/AGENTS.md`, keys, Playwright
  cache, dedicated engine data/socket dirs; deleting removes overrides so a fresh
  install reseeds from host inputs)
- `.factory/nginx/` (generated config)
- `.factory/ui-data/` (UI snapshot)
- `.factory/members-map.yaml`
- `.factory/workflows/` (and legacy `.factory/applied-workflow.yaml` if present)
- `.factory/runtime/` (installation id, applied state, journal/lock/emergency marker)

Preserves factory source/docs/config/inputs under `.factory/` (`.env`,
`global_config.yaml`, `PROJECT.md`, `flow.yaml`, instruction/role files,
`how_to_work_with_tasks.md`, scripts, tools, images source), project root `AGENTS.md`,
container images (`team-member:local`, `team-member:debian-full`, custom
`team-member:custom-*`, `factory-ui:local`, `nginx:1.27-alpine`,
`docker:27.5.1-dind`), and all unrelated Docker resources. Never runs
`docker system prune`. Non-interactive; once runtime/installation-id has been removed,
a repeated delete fails closed because it can no longer verify installation identity.
Re-running `.factory/install.sh` afterwards creates fresh runtime state and
containers.

## Tests

From the source checkout:

```bash
# Team-member image/smoke tests
cd docker/team-member
npm ci && npm run build && npm test

# UI backend tests and production build
cd ../../ui
npm ci && npm test && npm run build
# UI tests cover old/mixed snapshots, environment/container/log proxy auth,
# route scoping, malformed IDs, timeouts, log limits/redaction, poller live/stale
# state and fixture rendering of the Members view (loading/empty/error included).

# Shell syntax checks
for script in install.sh team.sh stop.sh delete.sh docker/team-member/docker-entrypoint.sh; do bash -n "$script" || exit 1; done

# Installer + Phase 16 planner/apply/fixture tests (no Docker daemon/privileged runs)
node --test tools/install/*.test.mjs

# Guarded disposable end-to-end harness (only with a disposable copy and a genuinely
# separate Docker environment; refuses default/shared daemons and live credentials)
DOCKER_HOST=unix:///tmp/disposable.sock FACTORY_SMOKE_DISPOSABLE=1 node tools/install/smoke-phase16.mjs --check

# Local image builds (enabled Docker client layer only where needed)
docker build -t team-member:local docker/team-member
docker build --build-arg INSTALL_DOCKER=1 -t team-member:local-docker docker/team-member
docker build --build-arg RUNTIME_IMAGE=node:24-bookworm -t team-member:debian-full docker/team-member
docker build -t factory-ui:local ui

# Opt-in disposable Docker-in-Docker Compose smoke test (privileged, explicit approval)
docker build --build-arg INSTALL_DOCKER=1 -t team-member:local docker/team-member
FACTORY_DOCKER_SMOKE_APPROVE=1 node tools/install/docker-smoke.mjs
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
