# Phase 1 — Team Member Image

Status: done (implemented and committed in `8ac1e21`)
Scope: `docker/team-member/` only. No manager/orchestration yet.

## Goal

A generic "team member" Docker image containing:

- Pi agent (installed by default, pinned version)
- SQLite (Node built-in `node:sqlite`) for task state
- A small REST API wrapper (no MCP in this phase)

A manager starts a container per member, passes setup env vars and an
instructions file, then creates text tasks over HTTP and monitors
status/results. The SQLite database is the single source of truth: the API
never serves cached state, it always reads task records from the DB.

## Locked decisions

- **Transport: REST only** (no MCP). MCP/gateway can be added later over the
  same service layer.
- **Env var naming:** uppercase with underscores (`PROVIDER_API_KEY`,
  `GIT_ACCESS`, `API_TOKEN`, ...).
- **Playwright:** runtime install when `PLAYWRIGHT=1`, cached under `/data`.
- **Git SSH key:** base64 PEM or raw PEM in `GIT_SSH_KEY`, or a path in
  `GIT_SSH_KEY_FILE`. No branch selection.
- **Git repo:** clone `GIT_REPO` into `/workspace` on startup if workspace is
  empty; if workspace is mounted/populated, skip clone.
- **Git off:** `GIT_ACCESS=0` hides/denies `git` via a PATH shim and skips
  clone/SSH setup.
- **Auth:** `API_TOKEN` is the bearer token for incoming calls. Missing/invalid
  token → rejected. If `API_TOKEN` is unset/empty, reject all `/api/v1/*`
  calls.
- **Persistence:** `/data` holds SQLite, Pi session/agent state, SSH key,
  Playwright cache. `/workspace` is the mounted or cloned work tree.
- **Monitoring:** status + task message/result only. No event/progress stream.
- **Role instructions:** `INSTRUCTION_FILE` (path inside container) is copied
  to the member's own `AGENTS.md` and injected into Pi's context.

## Repo layout (deliverable)

```
docker/team-member/
├── Dockerfile
├── docker-entrypoint.sh
├── package.json
├── package-lock.json
├── src/
│   ├── server.ts          # HTTP server + REST routes + auth
│   ├── worker.ts          # SQLite queue loop, task lifecycle
│   ├── pi-runner.ts       # Pi SDK session, report_result custom tool
│   ├── db.ts              # node:sqlite schema + queries
│   ├── config.ts          # env parsing/validation
│   └── prompts.ts         # base member system prompt assembly
├── test/
│   └── smoke.mjs          # HTTP-level acceptance test
└── README.md
```

## Environment variables

### Runtime setup vars

| Var | Default | Meaning |
|---|---|---|
| `PROVIDER` | — | Pi provider id (e.g. `anthropic`, `openai`, `deepseek`) |
| `MODEL` | — | Model id for that provider |
| `PROVIDER_API_KEY` | — | Runtime API key passed to Pi (`ModelRuntime.setRuntimeApiKey`) |
| `PLAYWRIGHT` | `0` | `1` = ensure Chromium is installed/available |
| `GIT_ACCESS` | `0` | `1` = git allowed; `0` = git denied |
| `GIT_SSH_KEY` | — | Base64-encoded or raw PEM private key (used if `GIT_ACCESS=1`) |
| `GIT_SSH_KEY_FILE` | — | Path to private key file inside container (alternative to `GIT_SSH_KEY`) |
| `GIT_REPO` | — | Clone URL; mounted into `/workspace` if workspace empty (used if `GIT_ACCESS=1`) |
| `API_TOKEN` | — | Bearer token for incoming API calls |
| `INSTRUCTION_FILE` | — | Path inside container to the member's instruction file (e.g. `/var/ok.md`) |

### Fixed/system settings

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP listen port |
| `WORKSPACE` | `/workspace` | Agent working directory |
| `DATA_DIR` | `/data` | Persistent state dir |

Notes:

- `PROVIDER`, `MODEL`, `PROVIDER_API_KEY` are required to execute tasks. If
  missing/invalid, the server still starts, `/health` works, `GET /status`
  reports not ready, and tasks fail with a clear error in `task.error`.
- `API_TOKEN` missing does **not** fall back to open mode: every
  `/api/v1/*` call is rejected.
- `GIT_SSH_KEY` / `GIT_SSH_KEY_FILE` are ignored when `GIT_ACCESS=0`.
- `GIT_REPO` is ignored (and logged as a warning) when `GIT_ACCESS=0`.
- If `INSTRUCTION_FILE` is set but does not exist, startup fails fast.

## Container startup sequence

`docker-entrypoint.sh` runs as root (required for runtime Playwright system
deps) and execs the Node server:

1. Ensure `/data` dirs exist.
2. **Stage instructions:** if `INSTRUCTION_FILE` is set, copy it to
   `/data/pi-agent/AGENTS.md` (fail if missing). If unset, use an existing
   `/data/pi-agent/AGENTS.md` if present; otherwise no role file.
3. **Git setup:**
   - `GIT_ACCESS=1`:
     - Resolve private key: `GIT_SSH_KEY_FILE`, or decode `GIT_SSH_KEY`
       (base64 if not starting with `-----BEGIN`, otherwise raw PEM). Write to
       `/data/ssh/id_key`, chmod `600`.
     - Prepare `/data/ssh/known_hosts` for `github.com`, `gitlab.com`,
       `bitbucket.org` (pre-seeded keys or `ssh-keyscan`) and configure git/ssh
       (`IdentitiesOnly=yes`, `UserKnownHostsFile=/data/ssh/known_hosts`,
       `StrictHostKeyChecking=accept-new`, `GIT_SSH_COMMAND`).
     - `git config --global --add safe.directory "$WORKSPACE"`.
     - Set a default commit identity if none configured
       (`user.name=team-member`, `user.email=team-member@localhost`).
     - If `GIT_REPO` is set and `$WORKSPACE` is empty, `git clone "$GIT_REPO"
       "$WORKSPACE"`.
   - `GIT_ACCESS=0`:
     - Create a `git` shim directory (e.g. `/opt/no-git/git`) that exits
       non-zero with a clear "git access is disabled" message and prepend it to
       `PATH`.
     - Skip key writing, known_hosts, and cloning.
     - Note: image cannot hide a `.git` directory mounted in `/workspace`;
       strict off means manager should not mount `.git`/credentials.
4. **Playwright:** if `PLAYWRIGHT=1`:
   - Export `PLAYWRIGHT_BROWSERS_PATH=/data/playwright`.
   - If `/data/playwright/.ready` is missing, run
     `npx playwright install --with-deps chromium` (pinned Playwright version,
     needs network + root) and create the marker on success. On failure, log
     error, continue; status reports `playwright_ready: false`. If `PLAYWRIGHT=0`,
     skip and do not export browser path.
5. **Start server:** open `/data/state.db`, run migrations, mark any tasks left
   in `running` as `interrupted`, then start the HTTP listener + worker loop.
6. Handle `SIGTERM`/`SIGINT`: stop accepting HTTP, abort an active Pi run,
   mark the running task `interrupted`, close DB, exit.

## Pi integration inside the container

- Pi package `@earendil-works/pi-coding-agent` pinned in `package.json`
  (also available as CLI in the image). Server imports the SDK.
- Session creation via `createAgentSession()`:
  - `cwd = $WORKSPACE`
  - `ModelRuntime.create()`; `setRuntimeApiKey(PROVIDER, PROVIDER_API_KEY)`;
    model from `getModel(PROVIDER, MODEL)`.
  - Persistent session/agent dir under `/data/pi-agent`; Pi session id stored in
    SQLite `meta` and reused across tasks and restarts. Session created lazily
    on first task; if config/model is invalid, task fails with clear error.
- **Context isolation (important):** workspace context discovery is disabled
  (`noContextFiles: true` in `DefaultResourceLoader`) so the project's manager
  `AGENTS.md` is never loaded by the team member. The member's own instructions
  are injected explicitly from `/data/pi-agent/AGENTS.md` via
  `agentsFilesOverride` (the staged `INSTRUCTION_FILE`).
- Base system prompt explains: you are a team member working in `/workspace`;
  complete the assigned task; you cannot ask interactive questions; call
  `report_result` when done.
- Tools: Pi defaults (`read`, `bash`, `edit`, `write`) plus a custom
  `report_result({ outcome, summary, artifacts? })` tool. `report_result`
  stores the JSON result on the current task in SQLite. If the agent never
  calls it, `result` stays null and `final_text` (last assistant message) is
  still recorded.
- One task at a time (single worker).

## SQLite

Path `/data/state.db`, WAL mode, `busy_timeout`, migrations via
`PRAGMA user_version`.

```sql
CREATE TABLE tasks (
  id               TEXT PRIMARY KEY,
  message          TEXT NOT NULL,
  status           TEXT NOT NULL,  -- queued|running|done|failed|cancelled|interrupted
  result           TEXT,           -- JSON from report_result
  final_text       TEXT,           -- last assistant message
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

- All task state transitions happen in the worker; HTTP handlers only insert
  queued tasks / request cancellation and always read task rows from SQLite.
- Restart: `queued` tasks stay queued and resume; `running` → `interrupted`.
- `cancel` on a queued task → `cancelled`; on a running task → abort Pi run and
  mark `cancelled`.

## REST API

Base path `/api/v1`. JSON request/response bodies. `Content-Type:
application/json`.

Auth: `Authorization: Bearer <API_TOKEN>` on every `/api/v1/*` request.

- Missing/invalid token → `401 {"error":"unauthorized"}`.
- `API_TOKEN` unset/empty → reject all `/api/v1/*`
  (`503 {"error":"API_TOKEN not configured"}`).
- `GET /health` is the only unauthenticated route (minimal liveness/readiness
  only, no task/config data).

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

### Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | `200 {"ok":true}` once server + DB are up |
| `POST` | `/api/v1/tasks` | Create task from `{ "message": "text", "idempotency_key"?: "..." }` → `201` task record. Missing/empty message → `400`. Duplicate idempotency key → returns existing task (`200`). |
| `GET` | `/api/v1/tasks?status=&limit=` | List tasks from DB, newest first (default limit 50). |
| `GET` | `/api/v1/tasks/:id` | Get one task (`404` if unknown). |
| `GET` | `/api/v1/tasks/:id/wait?timeout=30` | Long-poll up to `60s` (default 30) until task is terminal or timeout; always returns `200` with the current task record from DB. Client loops while status is `queued`/`running`. |
| `POST` | `/api/v1/tasks/:id/cancel` | Request cancellation; returns task record. |
| `GET` | `/api/v1/status` | Member status: `model_ready`, `provider`, `model`, `git_access`, `playwright_enabled`, `playwright_ready`, `busy`, `current_task_id`, queue counts, `session_id`, `workspace`, uptime. No secrets. |
| `POST` | `/api/v1/session/reset` | Start a fresh Pi session (old session file kept under `/data`); returns `200 {"session_id":"..."}`. |

Example:

```bash
curl -sS -X POST http://127.0.0.1:8080/api/v1/tasks \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"Create hello.txt with hello world"}'
```

## Instruction file (`INSTRUCTION_FILE`)

Compose passes the file into the container and points `INSTRUCTION_FILE` at it:

```yaml
environment:
  INSTRUCTION_FILE: /var/ok.md
volumes:
  - ./roles/developer.md:/var/ok.md:ro
```

The entrypoint copies `$INSTRUCTION_FILE` → `/data/pi-agent/AGENTS.md`.
That file is the member's only context file; it is loaded explicitly by the
Pi resource loader. We do **not** place it at `/workspace/AGENTS.md` because
that path belongs to the manager/project context and would collide.

## Build

- Base: `node:24-bookworm-slim`.
- apt: `bash ca-certificates curl jq ripgrep git` (git always present; runtime
  `GIT_ACCESS=0` disables it via shim). Playwright system deps installed at
  runtime by `playwright install --with-deps` per decision.
- App dependencies: None beyond Pi SDK + `playwright` package pinned (needed
  for the runtime Playwright install; no MCP SDK). Use `npm ci --omit=dev`.
- Fixed config: `WORKDIR /workspace`, `VOLUME /data`, `EXPOSE 8080`,
  `HEALTHCHECK` against `/health`, entrypoint `docker-entrypoint.sh`.
- Build context: `docker/team-member/`.

## Acceptance tests (phase 1)

1. Image builds and `GET /health` returns ok.
2. `API_TOKEN` unset → all `/api/v1/*` rejected; wrong/missing token → 401.
3. With provider credentials: `POST /tasks` returns a task; `wait`/`GET`
   transitions `queued → running → done`; `final_text` and `result` stored in
   SQLite and returned identically from DB; task `message` stored too.
4. `POST /tasks` with duplicate `idempotency_key` returns the same task.
5. Restart container with `/data` preserved: old tasks still returned; queued
   tasks resume; tasks left `running` become `interrupted`; Pi session reused.
6. `INSTRUCTION_FILE` contents appear as the member's instructions (prompt
   test task asks the agent to repeat a line from the file). Workspace
   manager `AGENTS.md` is not loaded.
7. `GIT_ACCESS=0` → `git` command blocked; `GIT_ACCESS=1` + `GIT_REPO` clones
   into an empty workspace; mounted non-empty workspace is not overwritten;
   `GIT_SSH_KEY`/`GIT_SSH_KEY_FILE` installs key with 0600.
8. `PLAYWRIGHT=1` installs Chromium under `/data/playwright` once; second
   container start with same `/data` reuses it; status reflects readiness;
   task can launch headless Chromium.
9. `cancel` works for queued and running tasks.

## Non-goals for phase 1

- MCP server/endpoint (REST only)
- Manager `AGENTS.md`, flow runner, orchestration/gateway
- Multiple concurrent tasks per member
- Artifact transfer (uses shared `/workspace` mount)
- Event/progress streaming; only status + message/result
- Git branch selection
- Non-root container user (root is assumed for runtime Playwright deps)
