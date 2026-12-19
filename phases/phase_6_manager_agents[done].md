# Phase 6 — Manager AGENTS.md Template + Flow YAML

Status: done (templates and installation instructions added)

## Goal

Give the manager (the user's Pi session) a project-specific `AGENTS.md` at the runtime
repo root, plus a `flow.yaml` describing the project workflow, and teach the
installation flow how to create/customize both.

## Decisions

- Manager runs from the **runtime repo root** (same directory as `members-map.yaml`,
  `.factory/`, `.env`, `global_config.yaml`). Pi auto-loads `AGENTS.md` from there.
- Template files live under `templates/` so they are not auto-loaded as Pi context:
  - `templates/manager-AGENTS.md` → copied to runtime root `AGENTS.md`
  - `templates/flow.yaml` → copied to runtime root `flow.yaml`
- `flow.yaml` is lightweight, manager-interpreted workflow guidance (stages, member
  route, goal/instructions, inputs/outputs, acceptance, gates, transitions,
  failure guidance). Not machine-validated by install scripts.
- No progress file: the manager is instructed to track tasks with its project tracker
  (default example: GitHub Issues via `gh`; configurable per project).
- Manager `AGENTS.md` keeps stable mechanics (runtime paths, REST API, workspace
  mapping, safety) and clearly marked `CUSTOMIZE` sections (project overview, member
  roster, tracking, workflow specifics).

## Deliverables

- `templates/manager-AGENTS.md`
- `templates/flow.yaml`
- Updated `INSTALLATION.md`: new Step 8 for creating/customizing `flow.yaml` and
  `AGENTS.md`, handoff moved to Step 9.
- This phase document.

## Template content

Manager `AGENTS.md` covers:

- Role: manager plans/delegates/verifies/reports; does not do member work itself.
- Runtime environment: runtime root files, `members-map.yaml` as route source of truth,
  host↔container workspace mapping (`.factory/members/<route>/workspace` =
  `/workspace`), stop vs delete safety.
- REST delegation: health/status/tasks/wait/cancel/session reset, bearer token from
  `.env` (`MEMBER_API_TOKEN`), task record/status/result fields, idempotency, one task
  at a time per member, self-contained task prompts, result verification.
- Workflow execution: read `flow.yaml`, stage loop, human gates, transitions,
  failures/retries, parallel rules, ask user when ambiguous.
- Task tracking (`CUSTOMIZE`): default `gh`/GitHub Issues behavior, create/update/close
  items, never put secrets there, ask user if tracker unavailable.
- Operating rules: no direct edits to generated files, no destructive actions without
  explicit user request, never print secrets.

`flow.yaml` template covers:

- `name`, `description`, ordered `stages`.
- Per stage: `id`, `name`, `member` (route from `members-map.yaml`), `goal`,
  `instructions`, `inputs`, `outputs`, `acceptance`, `gate` (`auto` | `human`),
  `next` (stage id, conditional transitions `{when, to}`, or `done`), `on_failure`
  guidance (`retry` | `stop` | stage id).
- Example end-to-end stages: discovery → architecture → implementation → review
  (pass/fail branch) → qa → release.

## Installation flow changes

`INSTALLATION.md` Step 8 instructs the installing AI to:

1. Get project goal and flow stages from the user (or existing project docs).
2. Copy `templates/flow.yaml` → `flow.yaml`; customize stages and verify every
   `member` route exists in `members-map.yaml`; remove unused examples.
3. Copy `templates/manager-AGENTS.md` → `AGENTS.md`; fill every `CUSTOMIZE` section
   (project overview, member roster from `members-map.yaml`/instruction files, flow
   summary, task tracking setup, project rules); remove template header/markers and
   placeholders; never add secrets.
4. Validate no placeholders remain and routes match.
5. Handoff (Step 9) reports the paths and tells the user to start the manager Pi
   session from the runtime directory.

## Out of scope

- No runtime/code changes to `install.sh`, `stop.sh`, `delete.sh`, or the team-member
  image.
- No automatic flow engine; the manager interprets `flow.yaml`.
- No automatic regeneration of manager `AGENTS.md`/`flow.yaml` on config changes.
