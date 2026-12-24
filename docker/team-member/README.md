# Team Member Docker Image

Generic Phase 1 team-member container: Pi coding agent (`@earendil-works/pi-coding-agent` `1.10.0`), SQLite task storage via Node 24's built-in `node:sqlite`, and a small REST API wrapper. No MCP server or endpoint is included.

The manager starts one container per team member, passes setup env vars and an instruction file, submits text tasks over HTTP, and reads status/results from SQLite (the single source of truth).

## Build

Build context is this directory:

```bash
# Default slim profile (standalone default)
docker build -t team-member:phase1 docker/team-member

# Debian Full runtime profile
docker build --build-arg RUNTIME_IMAGE=node:24-bookworm \
  -t team-member:debian-full docker/team-member
```

- Runtime profiles: `default` (`RUNTIME_IMAGE=node:24-bookworm-slim`, local tag
  `team-member:local`) and `debian-full` (`RUNTIME_IMAGE=node:24-bookworm`, local tag
  `team-member:debian-full`). The compiler stage stays on `node:24-bookworm-slim` for
  both profiles. Standalone builds without `--build-arg` use the slim default.
- Runtime apt packages: `bash ca-certificates curl jq ripgrep git openssh-client`.
- Docker client tooling (Docker CLI `27.5.1`, Buildx `0.19.0` and Compose plugin
  `2.32.4`) is a separate optional layer controlled by `INSTALL_DOCKER` (default
  `0`). The installer builds profiles/parents with `--build-arg INSTALL_DOCKER=1`
  only when at least one member using that image has `docker_access: isolated`; a
  profile shared by disabled and enabled members is built once with the layer and
  disabled members still receive no socket or daemon access. Build enabled images
  explicitly with `docker build --build-arg INSTALL_DOCKER=1 -t team-member:local
  docker/team-member` (or the same plus `RUNTIME_IMAGE=node:24-bookworm` for
  `debian-full`). Custom images extending an enabled built-in image inherit the
  tooling; the installer preflights Docker/Buildx/Compose before replacing any
  member.
- Every built-in member profile includes Node 24, Pi, the entrypoint, health check
  and runtime files regardless of the Docker client layer.
- Custom member images may extend `team-member:local` or `team-member:debian-full`
  (for example from `images/<name>/Dockerfile` with build context `images/<name>/`).
  Keep the factory entrypoint as the actual first `ENTRYPOINT` executable
  (`/usr/local/bin/docker-entrypoint.sh`), health check, root-compatible user,
  Node 24, Pi and `/app` runtime files. The installer preflights these properties
  before replacing members; compatibility checks do not establish that a custom
  recipe is trusted.
- Runtime app deps are installed with `npm ci --omit=dev` (pinned Pi SDK and `playwright` `1.66.1`; no MCP SDK).
- The default runtime stays lightweight: Chromium's Debian system libraries are
  not baked into the image. The entrypoint installs them only when `PLAYWRIGHT=1`;
  if a `/data/playwright` browser cache was preserved across a profile change it
  runs `playwright install-deps chromium` without re-downloading the browser.
- Source is TypeScript compiled in a separate build stage into `dist/`.
- Image contains the `pi` CLI on `PATH`, fixed `WORKDIR /workspace`, `VOLUME /data`, `EXPOSE 8080`, and a healthcheck against `/health`.

## Run

```bash
docker run -d --name member \
  -p 8080:8080 \
  -e API_TOKEN=change-me \
  -e PROVIDER=anthropic \
  -e MODEL=claude-sonnet-4-6 \
  -e PROVIDER_API_KEY=... \
  -e GIT_ACCESS=0 \
  -e PLAYWRIGHT=0 \
  -e INSTRUCTION_FILE=/var/ok.md \
  -e PROJECT_FILE=/var/project.md \
  -e TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md \
  -e PROJECT_SEED_FILE=/seed/PROJECT.md \
  -e TASKS_GUIDE_SEED_FILE=/seed/how_to_work_with_tasks.md \
  -v member-data:/data \
  -v ./workspace:/workspace \
  -v ./roles/developer.md:/var/ok.md:ro \
  -v ./PROJECT.md:/seed/PROJECT.md:ro \
  -v ./how_to_work_with_tasks.md:/seed/how_to_work_with_tasks.md:ro \
  team-member:phase1
```

### Environment variables

| Var | Default | Meaning |
|---|---|---|
| `PROVIDER` | — | Pi provider id (e.g. `anthropic`, `openai`, `deepseek`). Required to execute tasks. |
| `MODEL` | — | Model id for that provider. Required to execute tasks. |
| `PROVIDER_API_KEY` | — | Runtime API key passed to Pi via `ModelRuntime.setRuntimeApiKey`. Required to execute tasks. |
| `PLAYWRIGHT` | `0` | `1` = install/reuse Chromium under `/data/playwright` at startup (`--with-deps`). |
| `DOCKER_ACCESS` | `disabled` | `disabled` or `isolated`; only `isolated` explains the dedicated engine in the member prompt and expects the route socket. |
| `MEMBER_ROUTE` | — | Route name set by the installer; the worker verifies it against the dedicated engine's daemon labels before cleanup. |
| `DOCKER_HOST` | — | Explicit member socket, e.g. `unix:///run/factory-docker/docker.sock`, set by the installer only for `docker_access: isolated`. |
| `GIT_ACCESS` | `0` | `1` = git allowed (SSH key setup, safe.directory, optional clone); `0` = `git` PATH shim denies access. |
| `GIT_SSH_KEY` | — | Base64-encoded PEM or raw PEM private key (used only when `GIT_ACCESS=1`). Installed to `/data/ssh/id_key` mode `0600`. |
| `GIT_SSH_KEY_FILE` | — | Path to a private key file inside the container (alternative to `GIT_SSH_KEY`, used only when `GIT_ACCESS=1`). Copied to `/data/ssh/id_key` mode `0600`. |
| `GIT_REPO` | — | Clone URL cloned into `/workspace` only if `GIT_ACCESS=1` and `/workspace` is empty. Ignored with a warning when `GIT_ACCESS=0`. |
| `LESSON_REVIEW_HASH` | — | Installer-provided digest of the UI review credential. Reviews are disabled without it. |
| `TRAINING_MANAGER_HASH` | — | Installer-provided digest of the dedicated manager credential (`X-Training-Manager-Key`); manager training review decisions require it. |
| `TRAINING_UI_HASH` | — | Installer-provided route-scoped digest of the UI training credential (`X-Training-UI-Key`); user training toggle/undo require it. |
| `API_TOKEN` | — | Bearer token for `/api/v1/*`. If unset/empty, every `/api/v1/*` request returns `503` (no open mode). |
| `DOCKER_ENVIRONMENT_TIMEOUT_MS` | `3000` | Per-request deadline for read-only dedicated-engine environment/container/log queries. |
| `DOCKER_ENVIRONMENT_REFRESH_MS` | `10000` | Cache lifetime for successful environment summary responses. |
| `INSTRUCTION_FILE` | — | Path inside container to the role instruction file. Copied to `/data/pi-agent/AGENTS.md` only when that persistent file is missing (existing API edits are preserved on restart); missing file fails startup fast. |
| `PROJECT_FILE` | — | Agent-facing project description path (installed members use `/var/project.md`). When set, the entrypoint makes it a symlink to `/data/docs/project.md` and validates it is readable; pointer line `Project details are available in <PROJECT_FILE>` is normalized into `AGENTS.md`. |
| `TASKS_GUIDE_FILE` | — | Agent-facing task/result guide path (installed members use `/var/how_to_work_with_tasks.md`). When set, symlinked to `/data/docs/how_to_work_with_tasks.md` and validated; adds `Please read how to work with tasks here: <TASKS_GUIDE_FILE>` before the project pointer line. |
| `PROJECT_SEED_FILE` | — | Read-only host seed mount for the project description (installed members use `/seed/PROJECT.md`). Validated as a readable regular file when set; copied to `/data/docs/project.md` only when missing (existing copy preserved on restart). |
| `TASKS_GUIDE_SEED_FILE` | — | Read-only host seed mount for the tasks guide (installed members use `/seed/how_to_work_with_tasks.md`). Validated/copied like `PROJECT_SEED_FILE` to `/data/docs/how_to_work_with_tasks.md`. |
| `PORT` | `8080` | HTTP listen port. |
| `WORKSPACE` | `/workspace` | Agent working directory and repository mount point. |
| `DATA_DIR` | `/data` | Persistent state root (SQLite, Pi agent/session state, SSH key/known_hosts, Playwright cache). |

Notes:

- Missing or invalid model configuration does not prevent startup: `/health` works, `GET /api/v1/status` reports `model_ready: false`, and submitted tasks fail with a clear `task.error`.
- `GIT_ACCESS=0` skips key/known_hosts setup and clone, and creates a `git` shim under `/opt/no-git` prepended to `PATH` (plus a `/usr/local/bin/git` symlink so later `docker exec` commands also fail). The image cannot hide a `.git` directory or credentials mounted into `/workspace`.
- `GIT_ACCESS=1` installs the SSH key (if provided), prepares `/data/ssh/known_hosts` for `github.com`, `gitlab.com`, and `bitbucket.org` via `ssh-keyscan` (best effort), sets `GIT_SSH_COMMAND` with `IdentitiesOnly=yes` / `UserKnownHostsFile` / `StrictHostKeyChecking=accept-new`, adds `safe.directory` for the workspace, sets default commit identity if absent, and clones `GIT_REPO` into an empty workspace. A populated workspace is never overwritten. Factory-managed SSH keys are tracked by a digest marker under `/data/ssh/`; removing `GIT_SSH_KEY`/`GIT_SSH_KEY_FILE` or disabling `GIT_ACCESS` archives the stale factory-managed key under `/data/ssh/factory-key-archive/` instead of silently reusing it, while user-modified key files are preserved untouched and never used automatically without configuration.
- `PLAYWRIGHT=1` exports `PLAYWRIGHT_BROWSERS_PATH=$DATA_DIR/playwright` and, if `.ready` is absent, installs Chromium with `--with-deps` when this image has not yet installed the libraries; on success it writes `.ready` and a container-local `/etc/team-member/playwright-deps.ready` marker. If the cache already exists but the current image lacks the library marker (for example after a profile change), the entrypoint runs `playwright install-deps chromium` once. `PLAYWRIGHT=0` skips all Chromium library/browser installation. On failure it logs the error and the server continues with `playwright_ready: false`. Subsequent starts with the same container image and `/data` reuse the cache and libraries.
- Persistent state is kept under `/data`; workspace files live under `/workspace`. Per-container document copies live at `/data/docs/project.md`, `/data/docs/how_to_work_with_tasks.md`, and `/data/pi-agent/AGENTS.md`.
- `DOCKER_ACCESS=isolated` is an access grant only; it never mounts or exposes the host Docker socket. The installer starts a dedicated privileged Docker-in-Docker companion per route and shares only a per-route Unix socket with the member (`DOCKER_HOST=unix:///run/factory-docker/docker.sock`), with outer/member limits from `resources` and `docker_resources` (`--cpus`/`--memory`) and route-specific daemon labels (`factory.managed=true`, `factory.role=docker`, `factory.route=<route>`, reported by inner `docker info --format '{{json .Labels}}'` as a string array). The same member workspace is mounted at `/workspace` in both containers. The member prompt explains the dedicated engine, workspace-relative Compose bind mounts, `http://docker:3000` reachability for a project publishing port 3000 inside the engine, and keeping project-specific environment values out of Compose interpolation/build arguments. A dedicated engine separates project resources but cannot safely contain hostile workloads; use it only for trusted local projects.
- Task shell environment and cleanup: every task gets a unique valid `COMPOSE_PROJECT_NAME` (`factory-<route>-<task>`), and isolated task shells receive explicit `DOCKER_HOST`/`DOCKER_ACCESS=isolated`; disabled shells have `DOCKER_HOST` removed. The task `bash` spawn hook strips `DOCKER_CONTEXT` and factory credentials from the inherited shell environment (provider/model/API/Git-key/review/training names and secret-like keys) while the server process keeps its own model credentials and Git configuration. Before accepting work the worker verifies engine readiness and exact daemon identity on the expected Unix socket (`.Labels` is a string array; required labels `factory.managed=true`, `factory.role=docker`, `factory.route=<route>` must be present, exact and non-conflicting) and cleans abandoned workloads; identity is rejected before any destructive cleanup command. After every outcome (success, failure, cancellation, shutdown, crash recovery) it collects bounded, redacted failure diagnostics before removing all task containers (`rm -f -v`), named/anonymous volumes and non-builtin networks inside that dedicated engine—including standalone containers and overridden Compose names. `/workspace`, `/data`, images and build cache are preserved; no host-wide prune is used. Cleanup/identity errors fail closed and are surfaced in logs and task error text while cancellation/interruption statuses are preserved. Crash recovery repeats verification/cleanup before queued work is claimed.
- `PROJECT_SEED_FILE` (installed as `/seed/PROJECT.md`, read-only host `PROJECT.md` seed) seeds `/data/docs/project.md` only when missing; `PROJECT_FILE` (`/var/project.md`) is a symlink to that copy. The entrypoint normalizes `AGENTS.md` with the pointer line `Project details are available in /var/project.md` after a blank line, without embedding `PROJECT.md` content.
- `TASKS_GUIDE_SEED_FILE` (installed as `/seed/how_to_work_with_tasks.md`) seeds `/data/docs/how_to_work_with_tasks.md` only when missing; `TASKS_GUIDE_FILE` (`/var/how_to_work_with_tasks.md`) is a symlink to that copy. The entrypoint puts `Please read how to work with tasks here: /var/how_to_work_with_tasks.md` before the project pointer line, separated by a blank line, with no duplicate pointers and a trailing newline. Legacy standalone runs without seed env still work with directly mounted `/var/...` files.

### Startup sequence (`docker-entrypoint.sh`)

1. Create `$DATA_DIR`, `$DATA_DIR/docs`, `$DATA_DIR/pi-agent`, and `$WORKSPACE`.
2. Validate seed files (`PROJECT_SEED_FILE`, `TASKS_GUIDE_SEED_FILE`) when set; seed missing `$DATA_DIR/docs/project.md` and `$DATA_DIR/docs/how_to_work_with_tasks.md` from them (preserve existing copies on restart), and refresh the agent-facing symlinks at `PROJECT_FILE`/`TASKS_GUIDE_FILE`. If `INSTRUCTION_FILE` is set, copy it to `$DATA_DIR/pi-agent/AGENTS.md` only when missing (fail if source missing); preserve existing `AGENTS.md` otherwise. Always normalize pointer lines idempotently (task-guide pointer first, project pointer last, blank line between, trailing newline, no duplicates), without embedding referenced file contents.
3. Configure git (`GIT_ACCESS=1`) or install the git deny shim (`GIT_ACCESS=0`).
4. Install Playwright Chromium if `PLAYWRIGHT=1` and not cached.
5. `exec node /app/dist/server.js`. The server opens `$DATA_DIR/state.db`, runs migrations, marks leftover `running` tasks as `interrupted`, starts the HTTP listener and single-task worker, and handles `SIGTERM`/`SIGINT` by stopping HTTP, aborting the active run, marking it `interrupted`, closing SQLite, and exiting.

## Pi integration

- Session creation uses `createAgentSession()` with `cwd=$WORKSPACE`, `ModelRuntime.create()` + `setRuntimeApiKey(PROVIDER, PROVIDER_API_KEY)`, and `getModel(PROVIDER, MODEL)`.
- Agent/session storage lives under `$DATA_DIR/pi-agent`. Every task runs in a **fresh Pi session** created at task start and disposed when the task finishes; conversation history is never carried across tasks or restarts. Old session files remain under `/data` for audit/debugging, and the latest Pi session id is stored in SQLite `meta` under `pi_session_id`.
- Context isolation: `DefaultResourceLoader` is built with `noContextFiles: true` (and extensions/skills/prompt templates/themes disabled), and `agentsFilesOverride` injects only the staged `$DATA_DIR/pi-agent/AGENTS.md`. A manager/project `AGENTS.md` in `/workspace` is never loaded.
- Instruction reload: because each task builds a fresh resource loader/session from the current `/data/pi-agent/AGENTS.md`, document API edits (for example `PUT .../agents-md`) apply automatically to the next task; no session reset or container restart is required. A running task may finish with its starting instructions.
- Base system prompt (`src/prompts.ts`) explains the member role, workspace, non-interactive constraint, and `report_result`.
- Active tools: Pi defaults `read`, `bash`, `edit`, `write` plus custom `report_result({ outcome, summary, artifacts?, lesson_candidates? })`; the `bash` tool is overridden with a spawn hook that applies the per-task sanitized environment (`COMPOSE_PROJECT_NAME`, explicit `DOCKER_HOST` for isolated members, no factory credentials). Calling `report_result` stores JSON on the current task row. If never called, `result` stays `null` and `final_text` still stores the last assistant text.
- One task runs at a time; the worker checks/recoveries the dedicated engine before claiming queued work and cleans workload resources after each task outcome.

## SQLite

Database path: `$DATA_DIR/state.db`, WAL mode, `busy_timeout = 5000`, migrations via `PRAGMA user_version` (schema version 2).

The `lesson_candidates` table tracks each task’s proposals, severity changes, review
decisions and publication timestamps. See [the migration](src/db.ts) for its schema.
The task and metadata tables are shown below.

```sql
CREATE TABLE tasks (
  id               TEXT PRIMARY KEY,
  message          TEXT NOT NULL,
  status           TEXT NOT NULL, -- queued|running|done|failed|cancelled|interrupted
  result           TEXT,          -- JSON from report_result
  final_text       TEXT,          -- last assistant text
  error            TEXT,
  idempotency_key  TEXT UNIQUE,
  created_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
```

Restart behavior: `queued` tasks remain queued and resume; `running` tasks become `interrupted`; terminal tasks remain queryable. API endpoints always read task rows from SQLite (no cached task state).

## REST API

Base path: `/api/v1`. JSON request/response bodies (`Content-Type: application/json`). No event/progress streaming.

Auth: `Authorization: Bearer <API_TOKEN>` on every `/api/v1/*` request.

- `API_TOKEN` unset/empty: `503 {"error":"API_TOKEN not configured"}` for all `/api/v1/*` calls.
- Missing/invalid/malformed bearer token: `401 {"error":"unauthorized"}`.
- `GET /health` is the only unauthenticated route: `200 {"ok":true}`.

### Task record

```json
{
  "id": "tsk_...",
  "message": "implement feature X ...",
  "status": "queued|running|done|failed|cancelled|interrupted",
  "result": { "outcome": "pass", "summary": "..." },
  "final_text": "final assistant message",
  "error": null,
  "created_at": "2025-01-01T00:00:00.000Z",
  "started_at": null,
  "finished_at": null
}
```

`result` is parsed JSON from `report_result` or `null`. `error` is `null` unless the task failed/interrupted.

### Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | `200 {"ok":true}` once server + DB are up. Unauthenticated. |
| `POST` | `/api/v1/tasks` | Body `{"message":"text","idempotency_key?":"..."}`. `201` with the new task record; missing/empty/non-string `message` or invalid `idempotency_key` → `400`. Duplicate `idempotency_key` returns the existing task with `200`. |
| `GET` | `/api/v1/tasks?status=&limit=` | Returns a JSON array of task records, newest first (default limit `50`). Optional `status` filter; invalid `status`/`limit` → `400`. |
| `GET` | `/api/v1/tasks/:id` | Task record from DB, or `404`. |
| `GET` | `/api/v1/tasks/:id/wait?timeout=30` | Long-poll up to `60s` (default `30`, seconds; values clamped to `60`; negative/invalid → `400`) until the task is terminal or timeout. Always `200` with the current task record from DB for an existing task; `404` if unknown. Clients loop while status is `queued`/`running`. |
| `POST` | `/api/v1/tasks/:id/cancel` | Requests cancellation and returns the task record (`404` if unknown). A queued task becomes `cancelled`; a running task aborts the active Pi run and becomes `cancelled`; terminal tasks are returned unchanged. |
| `GET` | `/api/v1/status` | Member status (no secrets): `model_ready`, `provider`, `model`, `git_access`, `playwright_enabled`, `playwright_ready`, `busy`, `current_task_id`, `queue_counts` (`queued/running/done/failed/cancelled/interrupted`), top-level `queued`/`running` counts, `admission_state`, `lifecycle_protocol`, `lifecycle_revision`, `session_id` (latest/current Pi session id), `workspace`, `uptime` (seconds). `?readonly=1`/`?safe=1` skips Pi session creation for side-effect-free inspection. |
| `GET` | `/api/v1/lifecycle` | Side-effect-free admission inspection: `protocol`, `state` (`ready/draining/held/retired`), `queued`, `running`, `current_task_id`, `revision`. No Pi session is created. |
| `GET` | `/api/v1/environment` | Read-only dedicated-engine summary: `state` (`disabled/starting/ready/unavailable/stale`), `docker_access`, `running_containers`, `containers_total`, aggregate `memory_usage_bytes`, aggregate `cpu_usage_cores`, `stale`, timestamps and optional safe error text. Disabled members return immediately without Docker commands. |
| `GET` | `/api/v1/containers` | Read-only container summaries from this member's dedicated engine only: `id`, `name`, `state`, `status` (at most 100 displayed, no raw inspect/env). Disabled returns an empty disabled state. |
| `GET` | `/api/v1/containers/:id/logs?tail=100` | Bounded redacted log tail for a validated container ID (12-64 lowercase hex) belonging to this member's engine. `tail` is 1-500 (default 100), output is capped at 64 KiB, secrets are redacted, control/NUL characters removed; logs are untrusted text (project data may be sensitive). Malformed IDs/tails → `400`, unknown/other-route container → `404`, disabled → `503`. |
| `POST` | `/api/v1/session/reset` | Creates and stores a fresh Pi session id (old session files kept under `/data`); returns `200 {"session_id":"..."}`. Returns `409` while a task is running. Tasks always run in fresh sessions regardless. |
| `GET` | `/api/v1/lessons` | Lists this member’s pending, approved and rejected candidates, newest first. |
| `POST` | `/api/v1/lessons/:id/review` | Requires `X-Lesson-Review-Key` from the UI backend as well as bearer auth. Accepts `status` (approved or rejected) and `severity` (normal, important or critical). |
| `GET` | `/api/v1/files/agents-md` | Returns effective `AGENTS.md` (`{file,filename,content,revision}`), `ETag: "<revision>"`, or `404 {"error":"not found"}`. |
| `PUT` | `/api/v1/files/agents-md` | Body `{"content":"..."}`. Canonically normalizes line endings, removes only the recognized pointer lines and valid managed lesson block, regenerates critical lessons exactly once and appends each pointer once; idempotent; rejects malformed markers, invalid UTF-8, NUL, pointer-only/empty roles and effective documents over 256 KiB. Supports `If-Match` against the current `revision`; stale writes return `412` without overwriting later edits. |
| `GET` | `/api/v1/files/project-md` | Returns per-container `/data/docs/project.md` or `404`. |
| `PUT` | `/api/v1/files/project-md` | Writes non-empty UTF-8 content verbatim atomically to `/data/docs/project.md` and returns it. Supports `If-Match` conditional writes (`412` on stale revision). |
| `GET` | `/api/v1/files/tasks-guide` | Returns per-container `/data/docs/how_to_work_with_tasks.md` or `404`. |
| `PUT` | `/api/v1/files/tasks-guide` | Writes non-empty UTF-8 content verbatim atomically to `/data/docs/how_to_work_with_tasks.md` and returns it. Supports `If-Match` conditional writes (`412` on stale revision). |

See [Lesson review](../../TECH_DETAILS.md#lesson-review) for publication paths and retry behavior.
The server rebuilds the critical lessons block from approved database records on role updates.

Environment/container/log notes: these read-only routes use the same bearer auth/503 behavior and never expose raw inspect output, environment variables, Dockerfile contents, host paths or the Docker socket. They only run asynchronous timeout-bounded read-only Docker commands (`info`, `ps`, `stats --no-stream`, `logs --tail`) after verifying the dedicated engine's route-specific labels on `DOCKER_HOST`; no shell, arbitrary Docker command, container start/stop/exec or prune is possible through them. Successful environment summaries are cached for `DOCKER_ENVIRONMENT_REFRESH_MS`; after a failed refresh a previous successful result is returned with `state: stale`. Aggregate workload memory/CPU covers running containers in that member's engine; configured limits live in the installer snapshot, not the member.

Document API notes: all `/api/v1/files/:kind` routes use the same bearer auth/503 behavior; only `GET`/`PUT` are allowed (`405` otherwise); unknown kind returns `404`; `PUT` body must be a JSON object with string `content`, valid UTF-8 without NUL bytes, non-empty/non-whitespace-only (for `agents-md` checked after stripping canonical pointer lines), and at most 256 KiB (`413`); writes use temp file + rename mode `0644`; errors are JSON `{"error":"..."}`; content and tokens are never logged. Document API paths map through nginx from `/v1/<route>/files/...` to `/api/v1/files/...`.

## Lifecycle and admission (Phase 16)

- SQLite metadata persists the admission state (`ready`, `draining`, `held`, `retired`)
  and the lifecycle operation ID/revision across restarts.
- `ready`: tasks are accepted normally. `draining`: new task submissions return
  `503` with `{"code":"member_draining"}` and `Retry-After`; queued and running work
  continues with the original role until both counts reach zero. `held`: the member
  rejects new work and claims nothing until the host operation publishes it
  (`resume` to `ready`) or rolls it back. `retired`: an inactive identity whose route
  is gone; history and `/data` are retained for an explicit `--restore`.
- Admission is checked in the same SQLite transaction as the final task insert, after
  the request body is read. An existing `idempotency_key` still returns the original
  task even while draining. Status reads, waits, cancellation and read-only lesson
  views remain available. External role writes (`PUT .../files/agents-md`) and
  critical lesson publication return a retryable `409` conflict
  (`member_draining`/`member_held`) from the start of draining; the gate is checked
  at write time.
- Lifecycle mutations are private to the host CLI through a local Unix socket inside
  the member (`/run/factory-lifecycle.sock`, mode `0600`, configurable with
  `FACTORY_LIFECYCLE_SOCKET`) reached by a fixed `docker exec -i <container> node
  /app/dist/control.js` helper. The ordinary `MEMBER_API_TOKEN` alone cannot begin
  drain, hold, resume or retire. The same local document service is used for
  conditional writes to held/unpublished candidates.
- A staged candidate starts held via `FACTORY_START_HELD_OPERATION=<operation-id>`
  before listening/starting its worker; the initialization is one-time so normal
  later restarts keep their persisted state. A held worker never claims queued tasks.
- Lifecycle controls: `status`, `begin-drain`, `hold`, `resume`, `retire`, `claim`,
  `probe`, `get-document` and `put-document`, all scoped to one operation ID.
  Another operation cannot clear or take over a hold. `retire` finalizes a held
  identity as retired (no pending operation) before container removal; `claim`
  enters the held state for a restore.

The `lifecycle` test suite (`node --test test/lifecycle.test.mjs`, run by `npm test`)
covers side-effect-free inspection, request bodies crossing the drain boundary,
idempotency during drain, queued work finishing while draining, held-restart
behavior, two operation IDs, conditional document write races, malformed/oversized
roles, managed critical lessons exactly once, live-only edits surviving restart,
external write/publication gates, and shared canonical role fixtures with the
installer.

Example:

```bash
curl -sS -X POST http://127.0.0.1:8080/api/v1/tasks \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"Create hello.txt with hello world"}'

curl -sS "http://127.0.0.1:8080/api/v1/tasks/<id>/wait?timeout=30" \
  -H "Authorization: Bearer $API_TOKEN"
```

Secrets (`API_TOKEN`, `PROVIDER_API_KEY`, `GIT_SSH_KEY`) are redacted from logs and error text and are never returned by the API.

## Tests

```bash
cd docker/team-member
npm ci
npm run build
npm test
```

`test/smoke.mjs` and `test/lifecycle.test.mjs` are HTTP-level and unit suites with no real model calls. Most lifecycle tests use an injected fake Pi runner; integration tests run the real `PiRunner`/SDK loop against a local mock OpenAI-compatible HTTP endpoint (via `models.json`) to verify `report_result`, staged-instruction prompt injection, model workspace-`AGENTS.md` exclusion, fresh per-task sessions with no cross-task conversation history, session id persistence across restart, and automatic instruction reload after `PUT .../agents-md` without session reset/restart. The suite also covers config validation, SQLite migrations/queries/recovery, auth (unset token, missing/wrong token), request validation, task lifecycle (queued → running → done/failed/cancelled/interrupted), idempotency, DB-as-source-of-truth verification, wait timeout, queued/running cancellation, session reset and meta persistence, restart resume/interruption behavior, missing/invalid model handling, secret redaction, and the document API (auth/methods/validation/limits/pointer idempotency/missing docs/per-container isolation/no content or token leakage).

A real-provider end-to-end task requires valid provider credentials and is intentionally not part of the default smoke suite. Unit fixtures also cover task shell sanitization/Compose names, daemon identity/socket checks, cleanup ordering and failures, cancellation/shutdown/startup-recovery outcomes, disabled mode, and the read-only environment/container/log APIs (disabled/unreachable/wrong-route/malformed IDs, timeouts, log bounds/redaction, stale fallback and health/docs/tasks/lessons availability during Docker failures); see `tools/install/docker-smoke.mjs` (opt-in, privileged) for the disposable Docker lifecycle smoke test.
