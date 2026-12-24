# Phase 19 — Continuous per-bot self-improvement

**Status** — Done. The manager reviews the outcome of every assignment
to a training-enabled bot. If evidence shows that different instructions
would improve future work, the manager immediately revises that bot’s live
`AGENTS.md`. The user can inspect every decision and reverse an edit.

This document defines the behavior across all three phases. Phase 19 implements
the member storage, task hooks and instruction editing service. Continue with
[Phase 20](phase_20_training_api_and_manager%5Bdone%5D.md) for access and the manager
workflow, then [Phase 21](phase_21_training_dashboard%5Bdone%5D.md) for UI and end-to-end
verification. Deliver the phases together.

## One setting per bot

| Behavior | Training on | Training off |
| --- | --- | --- |
| Verify results and respect workflow gates | Always | Always |
| Evaluate the bot’s instructions after each completed assignment | Yes | No |
| Save the review, including a decision to leave the role unchanged | Yes | No new reviews |
| Publish justified corrections before the next delegation | Yes | No |
| See history, keep previous improvements and undo edits | Yes | Yes |
| Propose lessons and require human approval | Yes | Yes |

- Each brand-new member database starts **on**, including members added by
  `team.sh apply`. Migrate existing pre-training databases to **off** even
  if they contain no completed tasks. Detect the old schema before creating
  new tables. Persist the choice across restarts, upgrades and replacements
  that reuse the same data. A fresh database for a reused route starts fresh.
- Only a user changes the toggle in the dashboard. No global setting, setup
  wizard, training periods, automatic expiry, iteration limit or rule quota.
  Retain ordinary validation, document size limits and history pagination.
- Turning off immediately prevents further automatic edits, including those
  from queued, running and pending assignments. Preserve published changes,
  review history and human lesson decisions. Turning back on applies only
  to new assignments. Never revive work from an earlier enabled interval.
- The manager is an external agent. It decides what needs improvement. The
  member records evidence, validates requests and applies edits. There is
  no new model service and no additional workflow stage.

## Example from QA

The stage requires browser tests. The `qa` bot reports a pass, but its report
shows all browser tests were skipped. The manager rejects the result, examines
the current role and finds no guidance for a zero-test run. It records the
observation, a reference to the report and the reason for editing the role.

> When browser tests are required, report the suite, executed count, failures
> and skips. If zero tests ran, report the blocker and do not claim a pass.

The manager confirms the new revision. If the workflow permits a retry,
the next Pi session uses the updated role immediately. No restart is needed.
A truthful report of a blocked run shows the reporting correction worked even
though the stage still fails. Record that evidence on the next relevant review.
The `qa-architect` bot and the human lesson queue are unaffected.

## Scope of the Phase 19 implementation

### Member data and task lifecycle

- Extend the member SQLite migration in `docker/team-member/src/db.ts`.
  Preserve tasks, metadata, idempotency, lifecycle state and lesson candidates.
  Use durable per-member state with an enabled flag and a monotonic revision
  that changes on a real toggle. Bind eligibility to the setting at first task
  creation. An idempotent submission keeps its original eligibility.
- Capture the effective instruction revision actually read by Pi at task
  start. When an eligible task becomes `done`, including `outcome: fail`
  or a missing report, atomically make it discoverable as awaiting review.
  Exclude `failed`, `cancelled` and `interrupted` runs. Preserve ordinary
  failure reporting and task statuses. No backfill on migration.
- Expose pending work for manager recovery. Keep the existing task queue
  usable for older clients. The manager checks for outstanding reviews
  before assigning further work to that bot. Do not deadlock the worker,
  drain, other routes or legacy callers if the manager is offline.
- Persist one completed review per eligible task. Allow identical request
  replays after a lost response and reject conflicting duplicates. A toggle
  invalidates stale requests even across off/on. Serialize training decisions
  and setting changes, checking eligibility at the point of mutation.

### What gets stored

- Use stable IDs and timestamps. Associate each review with its source task,
  actor, original task instruction revision, setting revision, acceptance
  verdict, observation, concise rationale, evidence reference and decision
  (`changed` or `no_change`). Keep optional follow-up evidence linked to an
  earlier correction for that bot. Capture whether it was followed, missed
  or unverifiable when a later task provides relevant evidence.
- For changes store the exact reversible edits, before and after document
  revisions, publication status and undo history. User undo is a separate
  recorded event. Never delete or rewrite the original decision. Keep
  no-change reviews equally accessible, including their rationale.
- Support a summary with enabled state, revision, review totals, changed
  and reverted counts, last improvement time and pending work. Provide
  stable newest-first pagination and detail by ID. Store concise, observable
  reasons, excluding private reasoning, raw transcripts, secrets and logs.
  Avoid duplicating entire task or document contents in summaries.

### Editing and undo

- Allow the manager to add, refine, remove and consolidate instructions in
  the editable per-member role, including existing role text. Use precise
  edits with unambiguous original context. Reject ambiguous replacements
  or empty roles. Keep host role files, project and task guide, other bots,
  manager instructions, critical lessons and required pointer lines protected.
  No-change reviews must leave document bytes and revision unchanged.
- Use the existing canonical role parser and renderer. These are intentional
  live role edits. Follow current installer live-override handling and keep
  role-source conflict checks intact. Never silently replace host roles.
- Require an exact current revision for changes and undo. Serialize role
  writes, critical lesson publication, reviews and undo for the same document.
  Re-read the live role and approved critical lessons under the write lock.
  Respect lifecycle holds, draining and retirement. Validate UTF-8, document
  size, reserved markers, input bounds and known secrets before committing.
- Undo only the selected change. Preserve unrelated subsequent edits, approved
  lessons and pointers. If later changes overlap or context is ambiguous,
  return a conflict with no mutation. Prevent repeat undo from undoing twice.
- Journal publication in SQLite and atomically replace the file. Recover
  interrupted writes on restart, including a crash after rename. Verify the
  actual revision before reporting success. Never overwrite an unexpected
  revision or apply an unpublished automatic change after training was switched
  off. Distinguish an already published edit from an unapplied one on recovery.
  Expose unresolved conflicts for operator action.

## Acceptance checks for Phase 19

1. Test fresh, legacy including empty, reopened and reused databases. Verify
   independent toggles on two bots and persistent history beyond ten reviews.
2. Test off while running, off after completion and off/on before a stale
   review. Check repeated task submission, missing reports and every terminal
   state. Preserve normal task and human lesson behavior in both modes.
3. Exercise no-change, edit, consolidation, replay, stale revision, wrong task,
   concurrent critical lesson approval, lifecycle guards, failure injection
   around publication and recovery. Confirm a fresh runner reads the change.
4. Undo after unrelated live edits and lesson approval, then try overlapping
   edits and duplicate undo. Verify the history and document after restart.
5. Build the member, run the focused and existing member tests and report
   any unavailable infrastructure. Hand off the service contract to Phase 20.
