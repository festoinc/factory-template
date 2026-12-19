# Phase 7 — Human in the Loop

Status: done (flow/manager/installation templates updated)

## Goal

Make human-owned workflow steps first-class in `flow.yaml` so the manager knows from
the start which stages the user must handle and never submits those to a team-member
container. Previously only post-stage approval gates (`gate: human`) existed; that did
not mark a step as human-performed work.

## Flow schema changes

Every stage in `flow.yaml` must declare an `owner`:

- `owner: member` — performed by a team-member container. Requires `member: <route>`
  where `<route>` exists in `members-map.yaml`.
- `owner: human` — performed by the user (decision, manual action, external setup,
  input/credential handoff, review, etc.). Must **omit** `member`.

`gate: human` stays a separate concept: an approval checkpoint after the stage owner
finishes. An `owner: human` stage usually does not need `gate: human` (the user is
already doing the work), but the schema allows it.

Additional rules:

- `owner` is required on every stage. Missing/unknown `owner` is invalid.
- `owner: member` without a valid route in `members-map.yaml` is invalid.
- `owner: human` with a `member` field is invalid.
- `outputs` for member stages are expected files/dirs under the member's `/workspace`;
  for human stages they are the user's decision/result/artifacts recorded by the
  manager.
- `inputs`, `acceptance`, `gate`, `next`, `on_failure` work the same for both owners.

No machine validator exists in the install scripts; the installation AI validates the
flow when customizing it, and the manager must stop and ask the user if it encounters
an invalid/missing owner instead of guessing.

## Manager behavior (`AGENTS.md` template)

- Check `owner` before doing anything for a stage.
- **`owner: human`:**
  - never create a member task, never delegate to/substitute a member, never mark the
    stage complete on the user's behalf;
  - present the stage clearly to the user: name/id, goal/instructions, inputs to
    review, expected deliverables/decisions, acceptance criteria;
  - wait for the user's actual reply; record their decision/artifacts in the task
    tracker; place any needed files/results into the relevant member workspace or
    next task input;
  - advance only after the user confirms/completes; follow explicit user instructions
    if they delegate a decision, and never invent an answer.
- **`owner: member`:**
  - existing flow: prepare inputs, submit task via REST, poll `wait`, verify declared
    outputs/acceptance, gate, transition, record in tracker.
- `gate: human` still pauses for user approval after the stage owner completes,
  independently of ownership.
- If owner is missing/unknown, a member route is missing, or a human stage has a
  member, stop and ask the user.

## Deliverables updated

- `templates/flow.yaml`:
  - `owner` documented as required and added to every stage;
  - inserted an example human-owned stage (`product-confirmation`) between discovery
    and architecture, showing that the manager presents artifacts to the user and
    waits rather than delegating;
  - kept `gate: human` on the release stage to show the gate/ownership distinction.
- `templates/manager-AGENTS.md`:
  - workflow now branches on `owner` first;
  - new "Human-owned stages" subsection with do/don't rules;
  - invalid-owner handling and tracker note for human tasks.
- `INSTALLATION.md` Step 8:
  - ask the user to classify each stage's owner up front while designing the flow;
  - validate every stage has `owner`; member stages have valid routes; human stages
    have no `member`; explain `gate: human` is separate.
- `phases/phase_7_human_in_loop[done].md` (this file).

## Acceptance checklist

1. `templates/flow.yaml` contains both `owner: member` and `owner: human` stages;
   every stage has `owner`; no human stage has `member`.
2. `templates/manager-AGENTS.md` explicitly forbids delegating human-owned stages to
   members and defines how to ask the user, wait, record, and advance.
3. `INSTALLATION.md` instructs the installing AI to mark ownership from the start and
   validate it.
4. `gate: human` semantics remain documented as an approval checkpoint, not ownership.

## Out of scope

- No changes to install/stop/delete scripts, team-member image, or REST API.
- No machine-enforced flow schema validation; guidance/templates only.
- No UI/notification system for human tasks; the manager talks to the user in its
  Pi session and records work in the configured task tracker.
