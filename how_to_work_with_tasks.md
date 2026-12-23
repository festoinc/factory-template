# How to Work with Tasks

This guide explains the task/result contract for every agent in the factory.

## For team members: executing a task

You receive tasks as text messages from the manager (one task at a time). Your role
instructions and `PROJECT.md` define what you are responsible for.

### Report completion with the `report_result` tool

When you finish a task, call the `report_result` tool **before ending your turn**.
Do not answer only in prose — the manager reads the structured result.

Arguments:

```json
{
  "outcome": "pass",
  "summary": "Short summary of what was done and any important findings.",
  "artifacts": ["/workspace/path/to/important-output"]
}
```

- **`outcome`** (required string): use `"pass"` when the task is complete and meets
  the acceptance criteria, or `"fail"` when it could not be completed / is blocked.
  Flow transitions may check these values.
- **`summary`** (required string): concise description of what you did, decisions or
  assumptions you made, and blockers if any.
- **`artifacts`** (optional array): paths or references to important outputs,
  preferably under `/workspace/...`.

Examples:

```json
{ "outcome": "pass", "summary": "Implemented feature X and added tests.", "artifacts": ["/workspace/src/feature.js"] }
```

```json
{ "outcome": "fail", "summary": "Blocked: required schema file is missing; could not implement safely.", "artifacts": [] }
```

Rules:

- Always call `report_result` before finishing, even when the task failed — use
  `outcome: "fail"` and explain why in `summary`.
- Save and verify your files in `/workspace` before reporting; list key outputs in
  `artifacts`.
- The tool records the result for the currently running task. Calling it again
  overwrites the previous result, so make the final call complete and accurate.
- Do not try to set the task status manually. The task wrapper controls status.
- You cannot ask interactive questions; make reasonable assumptions and record them
  in `summary`.

### Proposing a lesson

If you found a reusable fix or a rule that could prevent future mistakes, include
`lesson_candidates` in your final `report_result` call. Omit it for routine work.
For example, a QA member might report the following result.

```json
{
  "outcome": "pass",
  "summary": "Started Redis and verified the integration tests.",
  "lesson_candidates": [
    {
      "title": "Integration test prerequisites",
      "lesson": "Start the local Redis service before running the integration suite.",
      "severity": "important"
    }
  ]
}
```

- Use `normal` for a useful tip, `important` for a repeatable fix and `critical` for a rule that should apply to every task for your role.
- Propose up to five candidates per task. Keep the title and lesson to one line of plain text each, up to 120 and 600 characters respectively. Exclude credentials, private data and raw logs.
- The final report on a completed turn can propose lessons for either outcome. Cancelled, interrupted and failed runs do not enqueue candidates.
- The dashboard user decides what to accept. Do not write lessons directly or treat unreviewed candidates as instructions.
- Consult approved files under `/data/lessons/important/` and `/data/lessons/normal/` when relevant. Approved critical rules appear in your member instructions on the next task.

### Task status lifecycle

Status is managed by the container wrapper, not by the agent:

| Status | Meaning |
|---|---|
| `queued` | Manager created the task; waiting for the member worker. |
| `running` | Worker claimed the task; Pi is executing it. |
| `done` | Pi finished the turn successfully; `result` and `final_text` are stored. The manager still verifies outputs/acceptance. |
| `failed` | The run failed (model/provider/config/tool error); `error` is set. |
| `cancelled` | The manager cancelled the task (queued task removed, or running task aborted). |
| `interrupted` | Container shut down/restarted while the task was running. |

### Where results are stored

All task state lives in SQLite at `/data/state.db`, table `tasks`:

| Column | Meaning |
|---|---|
| `id`, `message`, `created_at` | Task identity, input text, creation time. |
| `status` | One of the statuses above. |
| `result` | JSON stored by `report_result` (`outcome`, `summary`, optional `artifacts` and `lesson_candidates`). |
| `final_text` | Last assistant message text from the Pi run (fallback if `report_result` was not called). |
| `error` | Failure/interruption error text. |
| `started_at`, `finished_at` | Timing fields set by the worker. |
| `idempotency_key` | Optional dedupe key supplied by the manager. |

The API always reads these rows directly from SQLite.

## For managers: reading task status and results

Member API endpoints (through the factory gateway, authenticated with
`Authorization: Bearer $MEMBER_API_TOKEN`):

- `POST /api/v1/tasks` with `{"message": "...", "idempotency_key": "..."}` — queue a task.
- `GET /api/v1/tasks/:id` — current task record.
- `GET /api/v1/tasks/:id/wait?timeout=30` — long-poll until terminal or timeout;
  loop while `status` is `queued`/`running`.
- `GET /api/v1/tasks?status=&limit=` — list tasks.
- `POST /api/v1/tasks/:id/cancel` — request cancellation.

Task record returned by the API:

```json
{
  "id": "tsk_...",
  "message": "Implement feature X",
  "status": "done",
  "result": { "outcome": "pass", "summary": "...", "artifacts": ["/workspace/src/x.js"] },
  "final_text": "Done. I implemented ...",
  "error": null,
  "created_at": "...",
  "started_at": "...",
  "finished_at": "..."
}
```

- `result` is parsed from the JSON stored by `report_result` (or `null` if the agent
  never called it).
- `final_text` is the last assistant message.
- `status: "done"` means the agent finished its turn — **the manager must still verify
  the declared `outputs` and `acceptance` criteria** before treating the stage as
  accepted. For a `failed`/`interrupted` task, inspect `error`, fix/retry or escalate.

The member stores candidates separately in `lesson_candidates` in the same SQLite database.
Managers can read them through `GET /v1/<route>/lessons`. Leave decisions to the human
reviewer at `/ui/lessons`. Task acceptance and lesson approval are separate decisions.

### Editing per-member documents

Each member container also exposes its own persistent copies of three documents
through the gateway (same `Authorization: Bearer $MEMBER_API_TOKEN` auth):

- `GET|PUT /v1/<route>/files/agents-md` — effective `AGENTS.md` (role instructions
  plus the required task-guide/project pointers).
- `GET|PUT /v1/<route>/files/project-md` — that member's `PROJECT.md` copy.
- `GET|PUT /v1/<route>/files/tasks-guide` — that member's
  `how_to_work_with_tasks.md` copy.

`PUT` sends JSON `{"content": "..."}` and returns the stored content. Updates are
per container: they never modify `.factory/PROJECT.md`,
`.factory/how_to_work_with_tasks.md`, role files, or other members. For `agents-md`
send role instructions only. The member regenerates the managed critical lessons
block from approved records, strips existing canonical pointer lines and
appends the exact block (`Please read how to work with tasks here:
/var/how_to_work_with_tasks.md`, blank line, `Project details are available in
/var/project.md`) once, idempotently. Content must be non-empty UTF-8 Markdown
(≤256 KiB); errors use JSON `{"error":"..."}`. Updated instructions apply to the
member's next task automatically without session reset or container restart (each task
runs in a fresh Pi session); there is no reset/rollback endpoint. Never print the token or document secrets. See the
manager `AGENTS.md` for curl examples.
