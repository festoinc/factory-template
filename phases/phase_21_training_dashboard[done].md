# Phase 21 — Training toggle and expandable history

**Status** — Done. The Members page now includes training controls and history.
Verification covered member and UI HTTP handlers and Chromium with test data.
Live deployment was outside this verification.

Depends on [Phase 19](phase_19_self_improvement%5Bdone%5D.md) and
[Phase 20](phase_20_training_api_and_manager%5Bdone%5D.md). Deliver one control per bot
and make all training decisions inspectable in the existing dashboard.

## Member view

- Put a clearly labelled **Training** switch on each member card or row.
  Display the authoritative live value. A new bot shows On. A migrated bot
  starts Off. During loading or an outage show unknown or unavailable, never
  an invented default. Explain that switching off stops future automatic
  edits immediately and keeps past changes and history.
- A single switch changes only its own member. Disable duplicate submissions,
  show progress and confirm the returned state. Refresh on conflicts, errors
  and concurrent changes. Keep the rest of the dashboard interactive.
- Show a compact summary with review count, changes, reversals, last change
  time and outstanding reviews where applicable. No quota, countdown, global
  toggle, extra settings or routine approval prompt.
- Expand **Training history** in place. Fetch summaries lazily, newest first,
  with a way to load all older iterations. Preserve expanded rows during
  polling. Each iteration expands individually to show date, source task,
  observation, rationale, acceptance, evidence, decision, revision, exact
  readable diff when changed, subsequent checks and reversal history.
  Include no-change reviews with equal access to the rationale.
- Offer **Undo** on applied changes even with training off. Preview the
  affected text, confirm the specific reversal and use a current revision.
  Explain conflicts and allow refresh without overwriting unrelated work.
  Keep original decisions visible with their reversal status. Show interrupted
  publication or pending reviews with an actionable explanation.
- Support keyboard use, accessible switch names including the bot identity,
  disclosure state, narrow screens, long text and explicit loading, empty and
  error states. Render text safely. Keep the existing Lessons page, approval,
  severity selection and rejection independent.

## UI service and documentation

- Use the authenticated UI server to proxy the Phase 20 routes. Enforce
  known member routes, strict input and response validation, bounded requests,
  timeouts and same-origin mutation checks. Keep server secrets, raw member
  errors and full document contents out of the browser. Serve only necessary
  history fields. Never expose a manager review submission action in the UI.
- Update README, installation and operator documentation with defaults,
  toggle behavior, recovery, manager adoption, undo and the difference
  between training and lessons. Verify the release manifest after edits.

## Acceptance checks

1. Show two members with different values. Switch one off during work, refresh,
   restart and switch back on. Check immediate enforcement and isolation.
2. Expand changed and unchanged reviews across multiple pages. Check rationales,
   diffs, source task links, timestamps and totals. Exercise undo with training
   off, conflicting later edits, an unavailable member and a concurrent toggle.
3. Run the Phase 19 QA scenario through member and UI handlers. Verify the
   next session loads the edit, unrelated changes survive undo and lessons
   remain human-controlled in both modes. Use disposable fixtures.
4. Test unauthenticated and cross-origin requests, hostile text, malformed
   responses and credential exclusion. Build the UI, run UI tests serially
   and run the relevant member and installer suites. Check the rendered UI
   at desktop and mobile widths when a browser is available. Report exactly
   what ran, distinguishing simulations from live tests.
