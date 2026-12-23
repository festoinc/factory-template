# Team Member Docker Image

Generic Phase 1 team-member container: Pi coding agent (`@earendil-works/pi-coding-agent` `1.10.0`), SQLite task storage via Node 24's built-in `node:sqlite`, and a small REST API wrapper. No MCP server or endpoint is included.

The manager starts one container per team member, passes setup env vars and an instruction file, submits text tasks over HTTP, and reads status/results from SQLite (the single source of truth).

## Build

Build context is this directory:

```bash
docker build -t team-member:phase1 docker/team-member
```

- Base image: `node:24-bookworm-slim`.
- Runtime apt packages: `bash ca-certificates curl jq ripgrep git openssh-client`.
- Runtime app deps are installed with `npm ci --omit=dev` (pinned Pi SDK and `playwright` `1.66.1`; no MCP SDK).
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
| `GIT_ACCESS` | `0` | `1` = git allowed (SSH key setup, safe.directory, optional clone); `0` = `git` PATH shim denies access. |
| `GIT_SSH_KEY` | — | Base64-encoded PEM or raw PEM private key (used only when `GIT_ACCESS=1`). Installed to `/data/ssh/id_key` mode `0600`. |
| `GIT_SSH_KEY_FILE` | — | Path to a private key file inside the container (alternative to `GIT_SSH_KEY`, used only when `GIT_ACCESS=1`). Copied to `/data/ssh/id_key` mode `0600`. |
| `GIT_REPO` | — | Clone URL cloned into `/workspace` only if `GIT_ACCESS=1` and `/workspace` is empty. Ignored with a warning when `GIT_ACCESS=0`. |
| `LESSON_REVIEW_HASH` | — | Installer-provided digest of the UI review credential. Reviews are disabled without it. |
| `API_TOKEN` | — | Bearer token for `/api/v1/*`. If unset/empty, every `/api/v1/*` request returns `503` (no open mode). |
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
- `GIT_ACCESS=1` installs the SSH key (if provided), prepares `/data/ssh/known_hosts` for `github.com`, `gitlab.com`, and `bitbucket.org` via `ssh-keyscan` (best effort), sets `GIT_SSH_COMMAND` with `IdentitiesOnly=yes` / `UserKnownHostsFile` / `StrictHostKeyChecking=accept-new`, adds `safe.directory` for the workspace, sets default commit identity if absent, and clones `GIT_REPO` into an empty workspace. A populated workspace is never overwritten.
- `PLAYWRIGHT=1` exports `PLAYWRIGHT_BROWSERS_PATH=$DATA_DIR/playwright` and, if `.ready` is absent, runs `npx --no-install playwright install --with-deps chromium`; on success it writes `.ready`. On failure it logs the error and the server continues with `playwright_ready: false`. Subsequent starts with the same `/data` reuse the cache.
- Persistent state is kept under `/data`; workspace files live under `/workspace`. Per-container document copies live at `/data/docs/project.md`, `/data/docs/how_to_work_with_tasks.md`, and `/data/pi-agent/AGENTS.md`.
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
- Active tools: Pi defaults `read`, `bash`, `edit`, `write` plus custom `report_result({ outcome, summary, artifacts?, lesson_candidates? })`. Calling `report_result` stores JSON on the current task row. If never called, `result` stays `null` and `final_text` still stores the last assistant text.
- One task runs at a time.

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
| `GET` | `/api/v1/status` | Member status (no secrets): `model_ready`, `provider`, `model`, `git_access`, `playwright_enabled`, `playwright_ready`, `busy`, `current_task_id`, `queue_counts` (`queued/running/done/failed/cancelled/interrupted`), top-level `queued`/`running` counts, `session_id` (latest/current Pi session id), `workspace`, `uptime` (seconds). |
| `POST` | `/api/v1/session/reset` | Creates and stores a fresh Pi session id (old session files kept under `/data`); returns `200 {"session_id":"..."}`. Returns `409` while a task is running. Tasks always run in fresh sessions regardless. |
| `GET` | `/api/v1/lessons` | Lists this member’s pending, approved and rejected candidates, newest first. |
| `POST` | `/api/v1/lessons/:id/review` | Requires `X-Lesson-Review-Key` from the UI backend as well as bearer auth. Accepts `status` (approved or rejected) and `severity` (normal, important or critical). |
| `GET` | `/api/v1/files/agents-md` | Returns effective `AGENTS.md` (`{file,filename,content}`) or `404 {"error":"not found"}`. |
| `PUT` | `/api/v1/files/agents-md` | Body `{"content":"..."}`. Strips existing canonical pointer lines and appends the exact pointer block once (blank line separation, trailing newline); idempotent; rejects pointer-only/empty content with `400`; returns effective content. |
| `GET` | `/api/v1/files/project-md` | Returns per-container `/data/docs/project.md` or `404`. |
| `PUT` | `/api/v1/files/project-md` | Writes non-empty UTF-8 content verbatim atomically to `/data/docs/project.md` and returns it. |
| `GET` | `/api/v1/files/tasks-guide` | Returns per-container `/data/docs/how_to_work_with_tasks.md` or `404`. |
| `PUT` | `/api/v1/files/tasks-guide` | Writes non-empty UTF-8 content verbatim atomically to `/data/docs/how_to_work_with_tasks.md` and returns it. |

See [Lesson review](../../TECH_DETAILS.md#lesson-review) for publication paths and retry behavior.
The server rebuilds the critical lessons block from approved database records on role updates.

Document API notes: all `/api/v1/files/:kind` routes use the same bearer auth/503 behavior; only `GET`/`PUT` are allowed (`405` otherwise); unknown kind returns `404`; `PUT` body must be a JSON object with string `content`, valid UTF-8 without NUL bytes, non-empty/non-whitespace-only (for `agents-md` checked after stripping canonical pointer lines), and at most 256 KiB (`413`); writes use temp file + rename mode `0644`; errors are JSON `{"error":"..."}`; content and tokens are never logged. Document API paths map through nginx from `/v1/<route>/files/...` to `/api/v1/files/...`.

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

`test/smoke.mjs` is an HTTP-level and unit smoke suite with no real model calls. Most lifecycle tests use an injected fake Pi runner; integration tests run the real `PiRunner`/SDK loop against a local mock OpenAI-compatible HTTP endpoint (via `models.json`) to verify `report_result`, staged-instruction prompt injection, model workspace-`AGENTS.md` exclusion, fresh per-task sessions with no cross-task conversation history, session id persistence across restart, and automatic instruction reload after `PUT .../agents-md` without session reset/restart. The suite also covers config validation, SQLite migrations/queries/recovery, auth (unset token, missing/wrong token), request validation, task lifecycle (queued → running → done/failed/cancelled/interrupted), idempotency, DB-as-source-of-truth verification, wait timeout, queued/running cancellation, session reset and meta persistence, restart resume/interruption behavior, missing/invalid model handling, secret redaction, and the document API (auth/methods/validation/limits/pointer idempotency/missing docs/per-container isolation/no content or token leakage).

A real-provider end-to-end task requires valid provider credentials and is intentionally not part of the default smoke suite.
