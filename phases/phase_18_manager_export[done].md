# Phase 18 — Run the manager on a separate host

**Status** — Done. A manager can use the published team and workflow without
editing the factory's generated map or copying the factory home.

## Export contract

Run the export on the factory host.

```sh
.factory/manager.sh export --base-url https://factory.example.org --output ./manager-bundle
```

- Keep the existing loopback default for local managers and internal health
  checks. Accept a public HTTPS base URL for the exported map only. Reject
  credentials, query strings and fragments in that URL.
- Read one committed generation. Verify the map and its immutable workflow
  against the applied hashes. Export a manifest, a manager-facing roster,
  the referenced workflow, approved project and task instructions, manager
  template, API reference and [on-demand training guide](../TRAINING.md).
  Omit local paths unavailable to the manager.
  Publish atomically and refuse mixed generations or a pending operation.
- Use an explicit file and field list. Never copy `.env`, provider credentials,
  UI credentials, SSH keys, review keys, runtime state or member data. Keep
  the manager's customized `AGENTS.md` outside the refreshable directory.
  Supply `MEMBER_API_TOKEN` separately. The shared token can submit work and
  edit documents even when the bundle itself is read-only.
- Provide an authenticated way to compare the live generation with the local
  one before delegation. On mismatch, refresh the bundle and re-read the flow
  before assigning work. Show the refresh step after a successful team change.
- Support Git commit references for handing off work. Document optional
  operator-provisioned SSH access for installations that need direct workspace
  access. Keep SSH setup and key distribution outside export.

## Separate instructions by audience

Use a short `MANAGER.md` as the basis for the manager's `AGENTS.md`. Cover
roster discovery, delegation, task status, human gates, evidence, verification
and escalation. Move installation, upgrades, host paths, proxy setup, SSH,
stop, recovery and deletion to `OPERATOR.md`. Share one API reference covering
authentication, task lifecycle and the three per-member document endpoints,
including revision conflicts. Link both guides from the README.

## Acceptance tests

1. From a separate directory with no factory home or Docker access, authenticate,
   submit a task, inspect its result and read a member document through the gateway.
2. Replace a route and publish a new workflow. Confirm stale delegation stops
   and a refreshed manager uses the new route and observes human gates.
3. Verify that export leaves the host map and custom manager instructions
   untouched. Test secret exclusion, symlinks, interrupted export, concurrent
   apply and invalid URLs. Repeat the local-manager flow with the default URL.
