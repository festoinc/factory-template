# Shared API Reference

This reference is shared by local and exported managers and by operators. See
[MANAGER.md](MANAGER.md) for delegation workflow and [OPERATOR.md](OPERATOR.md)
for host/proxy operations and bundle export.

## Base URL, authentication and errors

- Local default gateway: `http://127.0.0.1:9000` (loopback only, used by local
  managers and internal health checks).
- Exported remote manager: the `gateway.base_url` in its manager-facing
  `members-map.yaml` (an operator-provided public HTTPS URL). Never put
  credentials, query strings or fragments in that URL.
- Authentication: `Authorization: Bearer $MEMBER_API_TOKEN`. Read the token
  from the factory host `.factory/.env` or receive it separately through the
  manager's environment/secret store. Never print it, write it into a bundle,
  `AGENTS.md`, task messages or logs. Missing/wrong credentials return `401`
  JSON `{"error":"unauthorized"}`.
- `/health` and `/v1/<route>/health` are unauthenticated liveness checks. All
  other endpoints below require the bearer token (the UI uses separate Basic
  auth and is not part of the manager API).
- API errors are JSON objects such as `{"error":"..."}`; maintenance/admission
  responses may also include `code` (for example `member_draining`,
  `member_held`, `member_maintenance`) and `retry_after` seconds, with an
  HTTP `Retry-After` header. Do not retry indefinitely; follow the task rules
  in `MANAGER.md`.

## Live generation comparison

`GET /api/manager/generation` (authenticated with the shared bearer token; not
Basic auth) returns the committed generation currently published by the host:

```json
{
  "schemaVersion": 1,
  "generation": 2,
  "workflow_file": "workflows/generation-2.yaml",
  "workflow_hash": "0123...64 hex...",
  "members_map_hash": "4567...64 hex..."
}
```

The host invalidates this metadata once the rollback journal is durable and
before published route/workflow changes, and publishes the new metadata only
after `runtime/applied.json` is successfully committed and verified. Therefore
`503 {"error":"live generation unavailable"}` is returned during apply cutover,
after an interrupted operation, or during rollback/recovery until a verified
committed generation is advertised. Treat `503` as transient: do not delegate
and do not assume your bundle is stale; wait and retry. `405` is returned for
non-`GET`/`HEAD` methods.

Before comparing generations, verify the local artifacts:

- **Remote manager bundle:** read `manifest.json` and require the exact allowed
  paths (`manifest.json`, `members-map.yaml`, the referenced workflow,
  `PROJECT.md`, `how_to_work_with_tasks.md`, `MANAGER.md`, `API.md`), no extra
  files or symlinks, and every file's byte count and SHA-256 to match
  `manifest.files`. Then compare `generation`, `workflow_file`,
  `workflow_hash` and `members_map_hash` with the endpoint response.
- **Local manager:** read `generation`/`workflow_file` from
  `.factory/members-map.yaml`, hash `.factory/members-map.yaml` and the
  referenced `.factory/workflows/generation-<N>.yaml` with `sha256sum`, and
  compare those values (`generation`, `workflow_file`, `workflow_hash`,
  `members_map_hash`) with the endpoint response.

If any field differs, the delegate decision is stale: stop assigning work, ask
the operator to refresh the bundle with a new `.factory/manager.sh export` (or
load the operator-refreshed bundle), re-verify manifest hashes, re-read
`members-map.yaml` and the newly referenced workflow, and verify again before
delegating. After a successful apply, exported bundles must be refreshed; the
host prints the refresh reminder.

## Per-member route API

A route `<route>` (from `members-map.yaml`) has `base_path` `/v1/<route>`.
Health: `GET /v1/<route>/health` → `200 {"ok":true}` (or a retryable `503`
maintenance response with `Retry-After` while a route is being replaced).

### Task lifecycle

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/<route>/tasks` | Create a task. JSON body: `{"message":"non-empty text","idempotency_key":"optional non-empty string"}`. Returns `201` for a new task or `200` for an existing idempotency match. |
| `GET` | `/v1/<route>/tasks?status=&limit=` | List tasks, optionally filtered by status (`queued|running|done|failed|cancelled|interrupted`) and bounded by `limit`. |
| `GET` | `/v1/<route>/tasks/<task_id>` | Read one task record. |
| `GET` | `/v1/<route>/tasks/<task_id>/wait?timeout=30` | Long-poll until terminal or timeout. Loop while `queued`/`running`; timeout is capped at `60` seconds. |
| `POST` | `/v1/<route>/tasks/<task_id>/cancel` | Request cancellation. |
| `GET` | `/v1/<route>/status` | Live member status (`model_ready`, flags, busy, queue counts, `admission_state`, `lifecycle_revision`, session metadata). Add `?readonly=1` for side-effect-free status. |
| `GET` | `/v1/<route>/lifecycle` | Side-effect-free admission state, queued/running counts, current task and revision. |
| `POST` | `/v1/<route>/session/reset` | Create a fresh Pi session id; avoid while busy. Each task already runs in a fresh session. |
| `GET` | `/v1/<route>/lessons` | Read lesson candidates/records; review decisions belong to the user at `/ui/lessons`. |

Task records contain `id`, `message`, `status`, `result` (`outcome`, `summary`,
`artifacts`, optional `lesson_candidates`), `final_text`, `error`, `created_at`,
`started_at` and `finished_at`. Status meanings:

| Status | Meaning |
|---|---|
| `queued` | Accepted; waiting for the member worker. |
| `running` | Worker claimed the task and Pi is executing it. |
| `done` | Turn finished; `result`/`final_text` stored. Verify evidence and acceptance; `done` is not automatic acceptance. |
| `failed` | Execution failed; inspect `error`. |
| `cancelled` | Cancellation requested and completed. |
| `interrupted` | Container restarted/shut down while running. |

Use a deterministic `idempotency_key` per stage/attempt. If a create outcome is
unknown, retry with the same key and use the returned existing task rather than
creating a duplicate; a new attempt after terminal failure uses a new key. Do not
run two tasks on the same member simultaneously, do not reroute automatically,
and never submit a human-owned stage. `503` maintenance or `409`/`503`
`member_draining`/`member_held` responses with `Retry-After` mean wait and retry
the same assignment only if it remains valid. The full member task/result
contract is in `how_to_work_with_tasks.md`.

Example (never echo the token):

```bash
set -eu
umask 077
BASE_URL="${BASE_URL:-http://127.0.0.1:9000}"
: "${MEMBER_API_TOKEN:?set MEMBER_API_TOKEN in the environment (never in the bundle)}"
: "${ROUTE:?set ROUTE to a route from members-map.yaml}"
AUTH_CONFIG="$(mktemp)"
trap 'rm -f "$AUTH_CONFIG"' EXIT
printf 'header = "Authorization: Bearer %s"\n' "$MEMBER_API_TOKEN" > "$AUTH_CONFIG"

curl -fsS --config "$AUTH_CONFIG" \
  -X POST "$BASE_URL/v1/$ROUTE/tasks" \
  -H "Content-Type: application/json" \
  --data '{"message":"Self-contained task...","idempotency_key":"stage-1-attempt-1"}'

# Set TASK_ID from the create response, then wait until terminal:
: "${TASK_ID:?set TASK_ID from the task create response}"
curl -fsS --config "$AUTH_CONFIG" \
  "$BASE_URL/v1/$ROUTE/tasks/$TASK_ID/wait?timeout=30"
```

Keep the token out of command arguments, shell history, logs and chat; the
`curl --config` file is private (`umask 077`) and removed on exit. Never echo
the token.

### Per-member document endpoints

Each member container has its own persistent copies of three documents. These
endpoints are **per container**: updates change only that member's `/data` copy
and never modify the host `.factory/PROJECT.md`,
`.factory/how_to_work_with_tasks.md`, role files, flow/config, UI data or other
members. There is no manager-file API, shared/global edit or reset/rollback
endpoint.

| Method | Path | Document |
|---|---|---|
| `GET`/`PUT` | `/v1/<route>/files/agents-md` | Effective member `AGENTS.md` (role instructions plus managed lesson block and required pointers). |
| `GET`/`PUT` | `/v1/<route>/files/project-md` | That member's `PROJECT.md` copy. |
| `GET`/`PUT` | `/v1/<route>/files/tasks-guide` | That member's `how_to_work_with_tasks.md` copy. |

`PUT` body is JSON `{"content":"..."}`. Responses are JSON
`{"file":"<kind>","filename":"<name>","content":"<stored content>","revision":"<revision>"}`
with an `ETag`/revision; `GET` returns the current content and revision. Use the
`revision` from `GET` as `If-Match` when updating to avoid overwriting a
concurrent edit. A stale revision returns `412` with
`{"error":"document revision changed","code":"revision_mismatch","revision":"<current>"}`
— re-read the document before retrying. Only `GET`/`PUT` are allowed; other
methods return `405` with `Allow: GET, PUT`. Missing documents/unknown routes
return `404`.

Content rules: valid UTF-8 Markdown, non-empty/non-whitespace-only, no NUL
bytes, at most 262,144 bytes (256 KiB) per file; larger content returns `413`.
Writes are atomic. For `agents-md`, send role instructions only: the member
server strips existing canonical pointer lines, regenerates the managed
`<!-- LESSONS:START -->` ... `<!-- LESSONS:END -->` critical-lessons section
from approved records, and appends the required pointer block once,
idempotently:

```text
Please read how to work with tasks here: /var/how_to_work_with_tasks.md

Project details are available in /var/project.md
```

Submitting the full effective file is idempotent; pointer-only content is
rejected. Updated `agents-md` applies automatically to that member's next task
without `/session/reset` or container restart (a running task may finish with
its old instructions; each new task starts in a fresh Pi session). While a
member is draining/held, `PUT .../agents-md` returns a retryable `409` with
`code` `member_draining`/`member_held` and `retry_after`. Existing documents
persist across restarts and reinstalls that keep `/data`; only deleting the
member data (for example `.factory/delete.sh`) reseeds them from host files.

Example:

```bash
set -eu
umask 077
BASE_URL="${BASE_URL:-http://127.0.0.1:9000}"
: "${MEMBER_API_TOKEN:?set MEMBER_API_TOKEN in the environment}"
: "${ROUTE:?set ROUTE to a route from members-map.yaml}"
AUTH_CONFIG="$(mktemp)"
trap 'rm -f "$AUTH_CONFIG"' EXIT
printf 'header = "Authorization: Bearer %s"\n' "$MEMBER_API_TOKEN" > "$AUTH_CONFIG"

curl -fsS --config "$AUTH_CONFIG" "$BASE_URL/v1/$ROUTE/files/agents-md"

# Set REVISION from the GET response revision field, then update with If-Match:
: "${REVISION:?set REVISION from the document GET response}"
curl -fsS --config "$AUTH_CONFIG" \
  -X PUT "$BASE_URL/v1/$ROUTE/files/agents-md" \
  -H "If-Match: \"$REVISION\"" \
  -H "Content-Type: application/json" \
  --data-binary '{"content":"# Updated role instructions"}'
```

A stale `REVISION` returns `412`; re-read the document and retry with the new
revision. Keep tokens out of command arguments and logs.

Never print `MEMBER_API_TOKEN` or paste secret document contents into logs or
chat.
