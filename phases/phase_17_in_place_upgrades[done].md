# Phase 17 — Upgrade an installed factory in place

**Status** — Done. Operators can upgrade existing factories without Git metadata
using a separate checkout or release archive. The [upgrade tests](../tools/install/upgrade.test.mjs)
cover legacy installations, data preservation and recovery after interruption.

## Operator workflow

Run these commands from a separately obtained, pinned release.

```sh
./upgrade.sh --target /opt/factory/.factory --plan
./upgrade.sh --target /opt/factory/.factory --apply
```

1. Verify the target home and installation identity. Read the current source
   manifest and applied generation. Report unknown versions honestly. For a
   pre-manifest install, match managed files against known release hashes and
   flag local modifications. Show which files, images and services will change,
   any downtime and any live role conflicts. Preview leaves the target untouched.
2. Stage the new installer and dependencies separately. Check the release
   manifest, validate the existing configuration and run the migration preview
   against the target paths. Support the same per-route role decisions as
   `install.sh`. Stop on conflicts before switching files.
3. On apply, hold the installation writer lock, recheck the plan, and journal
   the original source files before replacing them. Run the existing migration
   under that lock. Reuse its drain, ownership, verification and recovery logic.
   Block conflicting pending operations. For an interrupted first install,
   allow a verified source repair followed by bootstrap retry.
4. Report the installed source revision separately from the last successfully
   applied revision. Capture the release identifier or commit before first-run
   Git removal, with a content digest for modified trees. Write the applied
   revision in `runtime/applied.json` only after successful verification.
   Preserve it across routine team changes.
5. On failure before commit, recover the original services and restore the
   previous source. After commit, finish cleanup. Support a retry from the
   external release if the process dies between those steps.

## Ownership boundary

Use an explicit release file list for scripts, installer modules, member
runtime, UI source, templates and operator guides. Reject unsafe paths and
symlink escapes. Never synchronize the whole checkout with deletion enabled.
Preserve project-root `AGENTS.md`, `.env`, project and task instructions,
roster, roles, flow, custom image recipes, keys, member workspaces and data,
including retired routes, API edits, documents, lessons and review credentials.
Only the existing migration may publish generated configuration and state.

## Acceptance tests

- Start with copies of a pre-`team.sh` install and a `c271d72` install, both
  without Git. Upgrade each, then run a second preview with no changes.
- Preserve custom manager instructions, API-edited roles, pending lessons,
  workspaces and keys. Verify member authentication and the published workflow.
- Fail dependency installation, interrupt the source switch, and fail a
  candidate health check. Verify recovery and version reporting at each point.
- Document the tested first-upgrade procedure in the README and operator guide.
