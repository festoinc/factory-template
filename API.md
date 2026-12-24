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
- Local managers use `http://127.0.0.1:9000`; remote managers use their verified
  exported bundle's public HTTPS `gateway.base_url`. The same headers apply.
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
  `PROJECT.md`, `how_to_work_with_tasks.md`, `MANAGER.md`, `API.md`, `TRAINING.md`), no extra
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

## Training endpoints

Training lets the manager record per-bot reviews of completed assignments and
apply focused changes to that bot's live role instructions. Each member has its
own persisted training setting (fresh members start **on**; pre-training
databases migrate **off**). Only the dashboard user changes the toggle. Training
is separate from `lesson_candidates`/human lesson review and never bypasses
human-owned stages, human gates or `on_failure`.

All paths below are per member route: use
`<base_url>/v1/<route><suffix>` through the gateway (member-local path
`/api/v1...`). Every call requires `Authorization: Bearer $MEMBER_API_TOKEN`.

| Method and member suffix | Purpose | Required caller credential |
| --- | --- | --- |
| `GET /training` | Live setting, revision, counts, pending reviews and unresolved publications | Ordinary bearer |
| `GET /training/history?limit=&cursor=` | Newest-first bounded review summaries | Ordinary bearer |
| `GET /training/history/<review_id>` | One review with evidence, edits, publication and undo information | Ordinary bearer |
| `POST /tasks/<task_id>/review` | Submit a review decision for an eligible completed task | Manager: `X-Training-Manager-Key` |
| `PUT /training` | Set an explicit boolean against the setting revision | UI service: `X-Training-UI-Key` |
| `POST /training/history/<review_id>/undo` | Reverse one applied change against the live document revision | UI service: `X-Training-UI-Key` |

### Credential setup for local and remote managers

The installer persists two independent host-only secrets outside every member
mount, mode `0600`, and preserves them across restarts, reinstalls, upgrades and
team applies:

- `.factory/members/.training-manager-key` — the dedicated manager secret.
  Members receive only `TRAINING_MANAGER_HASH = sha256(TRAINING_MANAGER_KEY)`;
  the manager receives the raw `TRAINING_MANAGER_KEY` separately.
- `.factory/members/.training-ui-key` — the UI service secret. Each member
  receives `TRAINING_UI_HASH = sha256(HMAC-SHA256(TRAINING_UI_KEY, route))`;
  only the `factory-ui` service receives `TRAINING_UI_KEY`. Never give
  `TRAINING_UI_KEY` to the manager: only the raw `TRAINING_MANAGER_KEY` is
  provisioned to managers, while members receive only its digest. The UI
  service derives the route header value; browsers never see it.

No new `.env` or `global_config.yaml` training setting is required. For a
**local manager**, the operator/harness supplies `TRAINING_MANAGER_KEY` from
the host-only file (or copies the value into the manager's environment without
printing it); for a **remote manager**, transfer it out of band through the
same secret channel as `MEMBER_API_TOKEN`. Provision only
`TRAINING_MANAGER_KEY` (plus `MEMBER_API_TOKEN`) to managers; never send them
`TRAINING_UI_KEY` or the lesson review key, and never put any training secret
in the manager bundle, `AGENTS.md`, task messages, browser responses, prompts,
logs or shell command arguments. The exported bundle contains only the explicit
documentation/roster/workflow files and no credentials. Rotating a key requires
an explicit `.factory/install.sh` run so member/UI verification material is
recomputed; existing training toggle choices and history are preserved.

### Summary, history and detail

`GET /v1/<route>/training` returns the live state and outstanding work:

```json
{
  "enabled": true,
  "revision": 3,
  "updated_at": "2026-01-01T00:00:00.000Z",
  "review_count": 2,
  "changed_count": 1,
  "no_change_count": 1,
  "reverted_count": 0,
  "last_improvement_at": "2026-01-01T00:01:00.000Z",
  "pending_count": 1,
  "pending_reviews": [
    {
      "task_id": "tsk_0123456789abcdef01234567",
      "awaiting_since": "2026-01-01T00:02:00.000Z",
      "setting_revision": 3,
      "instruction_revision": "sha256-hex-revision-read-by-pi",
      "task_created_at": "2026-01-01T00:01:30.000Z",
      "task_finished_at": "2026-01-01T00:02:00.000Z"
    }
  ],
  "unresolved_publication_count": 0,
  "unresolved_publications": []
}
```

`GET /v1/<route>/training/history?limit=20&cursor=<opaque>` returns newest-first
summaries (`limit` integer 1–100, default 20; malformed limit/cursor → `400`
`invalid_limit`/`invalid_cursor`). Follow `next_cursor` until `null` to load
older reviews. `GET /v1/<route>/training/history/<review_id>` returns one
review's `edits` (`old_text`/`new_text`), `publication`, `undos`,
`follow_up_assessments`, `can_undo`, rationale, observation, acceptance,
evidence and missing-evidence explanation; unknown IDs return `404`.

### Submitting a review decision

Check `GET /v1/<route>/training` with the ordinary member bearer. Only when
`enabled` is true, follow [TRAINING.md](TRAINING.md) for the decision rules,
[request and response examples](TRAINING.md#submitting-a-review-decision)
and [recovery procedures](TRAINING.md#recovery-retries-and-errors).

### User toggle and undo (UI service only)

Managers must not call these endpoints or use raw document PUT to bypass a
disabled/rejected review. The UI service authenticates with the ordinary member
bearer plus the route-scoped header
`X-Training-UI-Key: HMAC-SHA256(TRAINING_UI_KEY, route)` (derived server-side;
browsers never receive the key). Externally the Phase 21 dashboard proxies user
actions through its authenticated same-origin UI API.

`PUT /v1/<route>/training` sets an explicit boolean against the setting
revision; send `{"enabled": false, "expected_revision": 3}` or a strong
concrete `If-Match: "3"` header. One of those is required: a missing revision
returns `400 revision_required` with no mutation, weak/`*`/malformed revisions
return `400 weak_revision`/`invalid_revision`, and stale setting revisions
return `412 setting_revision_mismatch` with `current_revision`. Lifecycle blocks
return retryable `409`; invalid booleans return `400 invalid_request`. Response
is the authoritative summary plus `changed`:

```json
{
  "enabled": false,
  "revision": 4,
  "updated_at": "2026-01-01T00:04:00.000Z",
  "review_count": 2,
  "changed_count": 1,
  "no_change_count": 1,
  "reverted_count": 0,
  "last_improvement_at": "2026-01-01T00:01:00.000Z",
  "pending_count": 0,
  "pending_reviews": [],
  "unresolved_publication_count": 0,
  "unresolved_publications": [],
  "changed": true
}
```

Turning off immediately prevents further automatic edits, even for queued,
running or pending assignments, and invalidates stale enabled-revision reviews;
published changes, history and human lesson decisions are preserved. Turning
back on applies only to new assignments and never revives old pending work.
Existing manual document PUT remains available with the ordinary bearer token,
but `training off` governs only the automatic review/edit path; managers must
not use manual writes to circumvent a disabled or rejected review.

`POST /v1/<route>/training/history/<review_id>/undo` reverses only that review's
applied change against the current live role. It requires a strong concrete
`If-Match: "<live revision>"` plus body `{"actor":"user-operator"}`. It works
even while training is off and preserves unrelated later edits, approved
critical lessons and pointers; overlapping/ambiguous later edits return `409
undo_conflict` with no mutation, duplicate undo returns `409 already_undone`,
and stale document revision returns `412 revision_mismatch`. Response includes
the updated review, separate recorded undo event, verified `revision` and
`publication_status: "published"`; original decision/history is never deleted
or rewritten.

For this UI-service-only call use the member bearer plus the route-scoped key
derived server-side from `TRAINING_UI_KEY` (never from the manager key):

```bash
set -eu
umask 077
: "${MEMBER_API_TOKEN:?set MEMBER_API_TOKEN in the environment}"
: "${TRAINING_UI_KEY:?set in the UI service only; never expose to browser or manager}"
: "${REVIEW_ID:?set REVIEW_ID from history/detail}"
: "${LIVE_REVISION:?set LIVE_REVISION from GET /v1/$ROUTE/files/agents-md}"
UI_ROUTE_KEY="$(node -e 'const c=require("node:crypto");process.stdout.write(c.createHmac("sha256",process.env.TRAINING_UI_KEY).update(process.argv[1]).digest("hex"))' "$ROUTE")"
UI_AUTH_CONFIG="$(mktemp)"
trap 'rm -f "$UI_AUTH_CONFIG"' EXIT
printf 'header = "Authorization: Bearer %s"\nheader = "X-Training-UI-Key: %s"\n' \
  "$MEMBER_API_TOKEN" "$UI_ROUTE_KEY" > "$UI_AUTH_CONFIG"
curl -fsS --config "$UI_AUTH_CONFIG" \
  -X POST "$BASE_URL/v1/$ROUTE/training/history/$REVIEW_ID/undo" \
  -H "If-Match: \"$LIVE_REVISION\"" \
  -H "Content-Type: application/json" \
  --data-binary '{"actor":"user-operator"}'
```


## Dashboard UI training proxy

The dashboard backend proxies the Phase 20 training contract for authenticated
browser sessions (HTTP Basic auth on the UI service). Browsers never receive
member API tokens, `TRAINING_UI_KEY`, manager credentials or raw member errors.

| Method and UI path | Purpose |
| --- | --- |
| `GET /api/ui/members/<route>/training` | Sanitized live summary, counts, pending reviews and unresolved publications |
| `GET /api/ui/members/<route>/training/history?limit=&cursor=` | Newest-first sanitized review summaries (`limit` 1–100) |
| `GET /api/ui/members/<route>/training/history/<review_id>` | One review with evidence, edits, publication, checks and undo history |
| `PUT /api/ui/members/<route>/training` | Toggle that member's setting with `{"enabled": boolean, "expected_revision": <int>}` (or a strong concrete `If-Match`) |
| `POST /api/ui/members/<route>/training/history/<review_id>/undo` | Reverse one applied change (`{}`, optional `expected_revision`, or strong `If-Match`; omitted revision resolves the live role revision) |
| `GET /api/ui/members/<route>/tasks/<task_id>` | On-demand concise sanitized source task summary (ID, status, timings, outcome and short redacted report summary; never raw task message, final text, errors, artifacts or logs) |

- Routes are limited to configured members; review IDs are validated; unknown
  query parameters or extra body fields are rejected.
- Toggle and undo are mutations. They require same-origin JSON requests with
  `X-Training-UI: 1` (and `Sec-Fetch-Site` absent or `same-origin`). The UI backend
  derives `X-Training-UI-Key = HMAC-SHA256(TRAINING_UI_KEY, route)` and sends it
  with the ordinary member bearer; manager review submission is never proxied.
- Undo automatically resolves the current live role revision when
  `expected_revision` is omitted so unrelated later edits survive. Conflicts map
  to sanitized `409`/`412` responses with `code`, and stale settings include
  `current_revision` for a refresh. Responses are validated and restricted to
  the fields needed by the dashboard; raw upstream errors and document contents
  are not forwarded. Upstream response streams are byte-capped while reading and
  oversized bodies are cancelled; the route-scoped derived UI credential is
  included in response redaction. Source task summaries verify the returned task
  ID matches the requested member task and expose only bounded, redacted fields.
