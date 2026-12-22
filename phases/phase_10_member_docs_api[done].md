# Phase 10 — Per-Member Document Editing API

Status: done (implemented and committed in `4ce23d9`)
Scope: per-member-container editable documents via REST API (`AGENTS.md`,
`PROJECT.md`, `how_to_work_with_tasks.md`), persistent per-container copies, automatic
instruction reload for subsequent tasks, and live document refresh in the UI.

Depends on: Phase 1 (team-member API), Phase 3 (installer/mounts), Phase 6/7 (manager
workflow), Phase 8 (`PROJECT.md`/pointers), Phase 9 (UI/gateway).

## Goal

Allow the manager to read and update three documents in **each member container**
through the existing member REST API (proxied by nginx):

- the member's effective `AGENTS.md` (role instructions plus required pointer lines);
- the member's `PROJECT.md` copy;
- the member's `how_to_work_with_tasks.md` copy.

Every update is **per container**: it affects only that member container's persistent
data volume and never modifies factory source files (`.factory/PROJECT.md`,
`.factory/how_to_work_with_tasks.md`, `roles/<route>.md`, `.factory/ui-data/`, etc.).
Other member containers are unaffected. The manager's host files are **not** part of
the API.

The manager can use the existing `MEMBER_API_TOKEN` bearer auth. No new auth scheme,
no reset/rollback endpoint, no version history, and no manager-file API.

## Locked decisions

1. **Targets:** member containers only. Each member has its own editable copies of all
   three documents. No shared/global project or tasks-guide edit; no API for manager
   files or factory source files.
2. **Routes (through nginx at `http://127.0.0.1:9000`):**
   - `GET /v1/<route>/files/agents-md`
   - `PUT /v1/<route>/files/agents-md`
   - `GET /v1/<route>/files/project-md`
   - `PUT /v1/<route>/files/project-md`
   - `GET /v1/<route>/files/tasks-guide`
   - `PUT /v1/<route>/files/tasks-guide`
   Internally these map to member server paths `/api/v1/files/<kind>` for the same
   three kinds. All require the existing `Authorization: Bearer <MEMBER_API_TOKEN>`
   (same 401/503 behavior as existing `/api/v1/*` routes). `GET`/`PUT` only; other
   methods return `405`.
3. **`AGENTS.md` semantics:** the manager sends **role instructions only**. The member
   server strips any existing canonical pointer lines from the submitted content and
   appends the exact setup block at the end:

   ```text
   Please read how to work with tasks here: /var/how_to_work_with_tasks.md

   Project details are available in /var/project.md
   ```

   The effective file ends with a trailing newline, has exactly one of each pointer
   line in that order, and is separated from the role instructions by a blank line.
   Submitting a full effective file is idempotent (pointer lines are stripped and
   re-appended once). `GET .../agents-md` returns the effective file (role instructions
   + pointer block).
4. **Persistence:** overrides live in the member's persistent `/data` volume:
   - `/data/pi-agent/AGENTS.md` — effective `AGENTS.md` (existing location).
   - `/data/docs/project.md` — per-container `PROJECT.md` copy.
   - `/data/docs/how_to_work_with_tasks.md` — per-container tasks guide copy.

   The entrypoint seeds missing copies from read-only factory seed mounts and preserves
   existing files on restart. `delete.sh` removes `.factory/members` (including these
   data volumes), so a fresh install after delete reseeds. An `install.sh` rerun that
   keeps the same member data volume preserves overrides. There is **no reset API**.
5. **Pointer paths stay unchanged:** `PROJECT_FILE=/var/project.md` and
   `TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md` remain the agent-facing paths and
   the pointer lines keep those exact paths. The entrypoint makes `/var/project.md` and
   `/var/how_to_work_with_tasks.md` symlinks to the per-container copies under
   `/data/docs/`. Installer mounts the factory files at read-only seed paths instead
   of mounting them directly at `/var/...`:
   - host `.factory/PROJECT.md` → `/seed/PROJECT.md:ro`
   - host `.factory/how_to_work_with_tasks.md` → `/seed/how_to_work_with_tasks.md:ro`
   - env `PROJECT_SEED_FILE=/seed/PROJECT.md`,
     `TASKS_GUIDE_SEED_FILE=/seed/how_to_work_with_tasks.md`
6. **Automatic instruction apply:** after `PUT .../agents-md`, the updated instructions
   must apply automatically to the member's next task; the manager must not need to
   call `/session/reset` or restart the container. No automatic reset endpoint is
   added. If a task is currently running, it may finish with the instructions it
   started with; the next task must use the updated file. `PROJECT.md` and
   `how_to_work_with_tasks.md` are read from `/var/...` at task runtime, so their
   updates are visible on the next read.
7. **Validation/safety (proposed rules):**
   - Request body for `PUT` is a JSON object with required string `content`; reject
     missing/non-object/non-string with `400`.
   - Content must be valid UTF-8 Markdown text (JSON string; reject NUL bytes).
   - Maximum content size: **256 KiB (262,144 bytes)** per file; larger returns `413`.
     Existing `MAX_BODY_BYTES` (1 MiB) remains as the outer body limit.
   - Reject empty/whitespace-only content with `400`. For `agents-md`, emptiness is
     checked after stripping the canonical pointer lines (so pointer-only content is
     rejected).
   - Writes must be atomic (write temp file in the same directory, then rename; mode
     `0644`); never leave partial files.
   - Response shape: `200` JSON
     `{ "file": "<kind>", "filename": "<AGENTS.md|PROJECT.md|how_to_work_with_tasks.md>", "content": "<stored content>" }`.
     `GET` on a missing document returns `404` JSON `{ "error": "not found" }`; unknown
     kind returns `404`.
   - Never include API tokens or other secrets in responses/logs; do not log document
     content. Errors use consistent JSON `{ "error": "..." }`.
8. **UI refresh:** pressing the existing UI **Refresh** button must show updated
   member documents without reinstalling. Flow/config snapshot stays install-time
   content (API does not modify factory files). Members page document viewers fetch
   live per-member content through the UI backend and reload open viewers on manual
   refresh; closed viewers load fresh content on next open.
9. **No UI mutations:** UI remains read-only (GET only); it only reads live documents
   from member APIs through nginx using the backend-only `MEMBER_API_TOKEN`.

## Member container implementation

### Entrypoint / seeding (`docker/team-member/docker-entrypoint.sh`)

- Ensure `${DATA_DIR}/docs` and `${DATA_DIR}/pi-agent` exist.
- Validate seed files when set (`PROJECT_SEED_FILE`, `TASKS_GUIDE_SEED_FILE`):
  regular file and readable.
- For each of project/tasks:
  - If the canonical copy under `${DATA_DIR}/docs/` is missing, copy the seed file
    into it and `chmod 0644`.
  - If the copy already exists, keep it (never overwrite API edits on restart).
  - If `PROJECT_FILE` / `TASKS_GUIDE_FILE` is set, create/refresh the symlink
    (`ln -sfn`) from that agent-facing path (e.g. `/var/project.md`) to the copy, then
    validate the agent-facing path exists/readable.
- `AGENTS.md` staging:
  - Only copy `INSTRUCTION_FILE` to `${DATA_DIR}/pi-agent/AGENTS.md` when the file
    does not exist yet (fresh data volume). If it exists, preserve it and log that it
    is preserved.
  - Always run the idempotent pointer-line append logic so existing/updated files
    contain the required pointer block (task-guide line first, project line last,
    blank line between them; no duplicates).
  - Keep `chmod 0644` on the staged file.
- Standalone/manual runs without seed env keep sensible existing behavior.
- Add `/seed` directory in `docker/team-member/Dockerfile` so file bind mounts have a
  parent directory.

### Member config / server (`docker/team-member/src/`)

- Document paths derive from `config.dataDir` / `config.agentDir`:
  - `agents-md` → `path.join(config.agentDir, 'AGENTS.md')`
  - `project-md` → `path.join(config.dataDir, 'docs', 'project.md')`
  - `tasks-guide` → `path.join(config.dataDir, 'docs', 'how_to_work_with_tasks.md')`
- Add authenticated `GET`/`PUT /api/v1/files/:kind` handling in `server.ts`:
  - Auth check already applies to all `/api/v1/*`; keep 503 when `API_TOKEN` unset.
  - Validate body/content/limits and pointer rendering as above.
  - For `agents-md` PUT: render effective content with canonical pointer block; write
    atomically; return effective content.
  - For project/tasks PUT: validate non-empty UTF-8 content and write verbatim
    atomically; return stored content.
  - Do not break existing task/session/status endpoints or their tests.
- `GET`/`PUT` route must not log content or tokens; no path traversal (fixed paths).
- Automatic instruction reload in `PiRunner`:
  - Current `createMemberResourceLoader` reads `AGENTS.md` once when an agent session
    is created and caches it in `agentSession`. Update `PiRunner` so a changed
    `AGENTS.md` is detected and applied automatically on the next task without a
    manager reset/restart (e.g. compare file content/hash in `getOrCreateAgentSession`
    and rebuild the cached agent session/resource loader when changed, while keeping
    the persisted session manager/session id; a running task may finish with its
    current prompt).
  - Keep existing member resource-loader isolation behavior (only staged
    `<agentDir>/AGENTS.md`; workspace `AGENTS.md` ignored).

## Installer changes (`tools/install/`)

- `config.mjs` member env/mounts:
  - env: keep `INSTRUCTION_FILE=/var/ok.md`, `PROJECT_FILE=/var/project.md`,
    `TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md`; add
    `PROJECT_SEED_FILE=/seed/PROJECT.md`,
    `TASKS_GUIDE_SEED_FILE=/seed/how_to_work_with_tasks.md`.
  - mounts: keep workspace/data/instruction mounts; change project mount target to
    `/seed/PROJECT.md:ro` and tasks-guide mount target to
    `/seed/how_to_work_with_tasks.md:ro` (keep source content hashes so member spec
    hash triggers container recreation when sources change).
- No new `.env` variables. `delete.sh`/`stop.sh` lifecycle unchanged (delete removes
  `.factory/members` runtime data as today).
- Update install/health/e2e checks as needed; existing member health/auth checks stay.

## UI changes (`ui/`)

### UI backend (`ui/server/app.mjs`, `ui/server/index.mjs`)

- Pass `gatewayUrl` and `MEMBER_API_TOKEN` (already available in `index.mjs`) to the
  UI request handler for live member document fetches through nginx. Keep token
  backend-only; never return/log it. Add bounded timeout and clean error handling.
- Add read-only endpoints (still behind UI Basic auth):
  - `GET /api/ui/members/:route/agents` — live fetch
    `GET /v1/<route>/files/agents-md`; response
    `{ route, filename: 'AGENTS.md', content }` (existing path kept, now live).
  - `GET /api/ui/members/:route/project` — live fetch project-md; response
    `{ route, filename: 'PROJECT.md', content }`.
  - `GET /api/ui/members/:route/tasks-guide` — live fetch tasks-guide; response
    `{ route, filename: 'how_to_work_with_tasks.md', content }`.
- Unknown route → `404`; member/upstream unavailable/timeout → `502`/`504` JSON
  error (no token/secret leakage); no snapshot fallback for member documents.
- Keep snapshot config/flow endpoints and 60s status polling behavior; Flow page
  `PROJECT.md` remains the install-time factory snapshot (API edits are per member).
- Make upstream fetch testable (inject fetch/client or configure gateway URL in
  tests).

### UI frontend (`ui/src/`)

- `MembersPage`: add live document viewers for each member covering all three
  documents (`AGENTS.md`, `PROJECT.md`, `how_to_work_with_tasks.md`), with
  rendered/raw views, loading/error/retry states, and clear per-container description.
  Reuse a generic document viewer; keep accessible controls and existing card layout.
- `api.ts` / `types.ts`: add fetchers/types for project and tasks-guide documents.
- Refresh behavior: `App.handleRefresh` triggers a refresh token/version passed to
  `MembersPage`; open document viewers reload live content when the user presses
  Refresh (closed viewers fetch on next open). Do not cache stale content across
  manual refreshes. Keep 60s status polling unchanged.
- Update footer/help text: config/flow from snapshot; member documents loaded live;
  Refresh reloads them.

## Manager/docs updates

- `templates/manager-AGENTS.md`:
  - Add a clear "Editing member documents via API" section with routes, `GET`/`PUT`
    curl examples using `Authorization: Bearer $MEMBER_API_TOKEN` from
    `.factory/.env`, JSON body `{"content": "..."}`, pointer-line behavior for
    `agents-md`, per-container/no-factory-change semantics, validation limits, no
    reset endpoint, and reminder to never print the token.
  - Update existing wording that says members receive the same project description
    read-only: now each member has a per-container copy seeded from the factory file
    and editable via the API; manager's `.factory/PROJECT.md` remains the canonical
    host file and is not changed by member API calls.
- `INSTALLATION.md`, `TECH_DETAILS.md`, and `templates/PROJECT.md`: update mounts,
  seed env/paths, per-container copies, API endpoints, automatic reload, UI live
  refresh, and persistence/delete behavior. Keep pointer paths exact.
- Update `how_to_work_with_tasks.md` manager section (or equivalent) with a short
  pointer/description of the new document API if appropriate; do not duplicate the
  whole manager guide.

## Tests and acceptance

- `docker/team-member` smoke tests:
  - New routes require auth (`401`/`503`) and reject wrong methods (`405`)/unknown
    kinds (`404`).
  - `GET`/`PUT` for all three documents; PUT `agents-md` appends exact pointer block,
    is idempotent, strips duplicate pointer lines, rejects pointer-only/empty content;
    size limit (`413`), invalid body (`400`), missing docs (`404`), atomic write
    (read-back content), no token/content logging.
  - Per-container isolation: writing project/tasks/agents affects only that
    `dataDir`; no host/factory files touched.
  - Automatic `AGENTS.md` reload: with the real PiRunner + local mock provider, a task
    after `PUT .../agents-md` observes the new instructions without calling session
    reset/restart; existing session/reset behavior still works.
- `ui` tests/build:
  - UI Basic auth still protects all endpoints; new document endpoints fetch live
    upstream with bearer token, return content, map errors, and never leak token.
  - Frontend typecheck/build (`npm test && npm run build`) passes; refresh token
    wiring compiles and behaves as designed.
- Full temp-install e2e:
  - Fresh install seeds each member's copies; `/var/project.md` and
    `/var/how_to_work_with_tasks.md` point to per-member copies; effective `AGENTS.md`
    has pointer lines.
  - API PUT via nginx on member A changes only A's documents; host `.factory/PROJECT.md`,
    `.factory/how_to_work_with_tasks.md`, role files, and member B remain unchanged.
  - `docker restart factory-A` preserves A's API-edited documents; fresh delete/install
    reseeds.
  - UI backend returns live updated docs for A after API edit (and Refresh in browser
    would refetch); no secret leakage in responses/logs; existing gateway/member/UI
    health/auth checks still pass.
- Run existing test suites and update any tests/docs affected by mount changes.

## Out of scope

- No API for manager host files (`AGENTS.md`, `.factory/PROJECT.md`,
  `.factory/how_to_work_with_tasks.md`), no factory-file modification via member API.
- No shared/global project/tasks guide updates across members; no cross-container sync.
- No reset/restore endpoint, no revision history/backups.
- No UI editing/mutation endpoints; UI remains read-only.
- No auth changes beyond reusing `MEMBER_API_TOKEN`; no new `.env` keys.
- No changes to task lifecycle, session reset semantics, flow execution, or manager
  communication rules.
