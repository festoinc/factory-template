# Phase 16 — Change the team while the factory is running

**Approved direction** — Extend the existing Node.js installer and Docker client on a single host. Keep `install.sh` for setup, repair and upgrades. Add `team.sh plan` and `team.sh apply` for routine changes after installation. Both entry points must use the same member comparison and execution code.

**Status** — Done. The [acceptance results](#acceptance-results) cover the implementation in `c271d72` plus the subsequent rollback, readiness and smoke test fixes.

The operator workflow is in sections 1–3. Sections 4–8 define how to change a running team. Sections 9–11 cover migration, implementation order and acceptance tests.

## 1. Operator experience

From the installed project root, edit `.factory/global_config.yaml`, the affected role files and, when needed, `.factory/flow.yaml`. Preview the differences and apply them explicitly.

```sh
.factory/team.sh plan
.factory/team.sh apply
```

The following sequence is the primary acceptance scenario. Start with `developer` and `qa` running. Names in the examples are route keys. A project using `qa-member` should keep that key.

### Add an architect

Create `.factory/roles/architect.md` and add this entry under the existing `members` map. Use a model supported by the configured provider.

```yaml
  architect:
    model: claude-sonnet-4-6
    instruction_file: roles/architect.md
```

With a compatible default image already installed and no workflow edit, the preview should look like this.

```text
+ architect   create        default image already installed
  developer   keep          running
  qa          keep          running
  gateway     reload        add /v1/architect/
  manager     refresh       add architect to members-map.yaml
  dashboard   refresh       add architect to Members and Lessons
```

Adding a route makes the member available for delegation. To include it in a workflow, assign it a stage in the same edit or a later apply. Never invent stages or change human approvals.

### Turn QA into automation QA

Keep the `qa` key and edit the existing `.factory/roles/qa.md`. Describe the tests to automate, how to run them and the expected evidence. Update the QA stage instructions if they still require manual testing.

| Edit | Planned action | What stays intact |
| --- | --- | --- |
| Change only the text in the same role file | Drain QA, update its live instructions, verify and resume | All container IDs, gateway routes and member data |
| Also enable `playwright: true` | Drain once, replace QA, verify Chromium and apply the new role before resuming | Developer and architect containers, QA identity and data |
| Change the route to `automation-qa` | Explicitly show retirement of `qa` and creation of a separate identity | Original QA data stays under `members/qa/` |

A member's identity is its route. Its responsibilities can change. Never infer a rename or transfer private data between routes.

### Retire and optionally restore the architect

Reassign or remove architect-owned stages, fix affected transitions, then remove the `architect` entry. If a stage still depends on that route, report its ID and block the entire apply before changing Docker.

On success the architect disappears from the gateway, manager map, UI and polling. Keep `.factory/members/architect/{workspace,data}`, its task history, documents, lessons and role source. Do not call `delete.sh`. To restore the same identity, add its configuration back and use `--restore architect` on plan and apply. Show retained data in the preview. Require a different unused route for a fresh identity. Permanent per-member data deletion is outside this phase.

## 2. Scope and compatibility

- Reuse the current YAML schema, Docker network, private bind mounts, local gateway at `127.0.0.1:9000`, bearer authentication and dashboard login. No always-running host controller, file watcher, Compose conversion, Kubernetes dependency or dashboard write controls.
- Preserve the existing first-install relocation and project layout. Only the original install path may relocate files. `team.sh` resolves its own directory, requires `.factory-home`, installed dependencies and a running, compatible factory. It works from any current directory and never touches Git metadata.
- Keep phases [11](phase_11_member_image_profiles%5Bdone%5D.md) and [12](phase_12_custom_member_images%5Bdone%5D.md) as the image resolution layer. Integrate the companion engines and cleanup rules from [13](phase_13_member_docker_access%5Bdone%5D.md) and [14](phase_14_docker_lifecycle%5Bdone%5D.md) when available. Preserve the environment fields and views from [15](phase_15_member_environment_ui%5Bdone%5D.md). Do not require those features to manage a basic team or accept unsupported YAML fields prematurely.
- Keep per-member edits to project and task-guide documents intact. Changes to shared seeds, provider, credentials, review key, common runtime or UI image belong to an explicit installer run. Report all affected routes and block a mixed routine apply instead of silently applying part of it.
- A routine change must leave unrelated members running and reachable, including in-flight task waits. The member being replaced may be temporarily unavailable. Describe one-time migration downtime separately from routine changes.

## 3. Command contract

| Command or option | Required behavior |
| --- | --- |
| `team.sh plan` | Validate and inspect. Sort by route, show reasons, existing workload, retained data, shared actions, warnings and blockers. Print an explicit no-change result. |
| `team.sh apply` | Acquire the installation lock, recompute and print the plan, then execute it. No implicit force, cancellation, pruning or permanent deletion. |
| `--drain-timeout 300` | Positive integer seconds. Default 300 for the whole drain step. Show the effective deadline and report blocking route, task ID and queued count on timeout. |
| `--restore ROUTE` | Acknowledge reuse of a specific retired member's retained state. Repeat for multiple routes. |
| `--role-source qa=file` or `--role-source qa=live` | Resolve a specific role conflict using the host file or the live member copy. Repeat per route. Never write back to the host role file automatically. |
| `team.sh recover` | Resume recovery of an interrupted operation under the same lock. Report the outcome. A second recovery with nothing pending succeeds without changes. |

Options for a planned change work on both `plan` and `apply`. Reject unknown commands, malformed values, contradictory choices and options for unrelated routes. Preview is advisory. If inputs or observed identities change during execution, stop and replan before applying further changes. No stored preview is authority to mutate Docker.

Use exit code `0` for a valid preview, successful apply, recovery or no-op, `2` for invalid input or a blocked plan, `1` for execution failure with recovery complete and `3` for incomplete recovery. Keep diagnostics concise, redacted and actionable.

### A genuinely read-only preview

- No relocation, dependency install, directory creation, key generation, build, pull, Docker mutation, state write, task submission or document update. Do not run `configureReview()` in its current key-creating form. Split reading and deriving credentials from first-install key creation.
- Inspect Docker and use a side-effect-free member query for admission state, queue counts and role revision. The current [status handler](../docker/team-member/src/server.ts) calls `getSessionId()`, which can create a Pi session. Avoid that code path during preview.
- Report missing images or unresolved builds accurately. A no-op apply must leave container IDs, start times, document revisions, generated files and gateway workers unchanged.

## 4. Shared planner and state

### Code boundaries

| Area | Work |
| --- | --- |
| [install.sh](../install.sh), new `team.sh` and `tools/install/team.mjs` | Thin entry points. Keep bootstrap separate from routine commands. |
| [install.mjs](../tools/install/install.mjs), new `plan.mjs` and `apply.mjs` | Extract discovery, pure comparison and ordered execution. Replace the eager stale-container removal loop. Installer upgrades use the same task protection and ownership rules. |
| [config.mjs](../tools/install/config.mjs), [docker.mjs](../tools/install/docker.mjs) | Separate runtime and document comparisons. Add bounded inspect, stop, rename, start, remove-by-ID and local member requests. Pass argument arrays and stream private payloads through stdin. |
| New `state.mjs`, [atomic.mjs](../tools/install/atomic.mjs) | Installation identity, lock, last successful state, operation journal and recovery. |
| [generators.mjs](../tools/install/generators.mjs), [ui.mjs](../tools/install/ui.mjs), [health.mjs](../tools/install/health.mjs) | Stage and validate generated outputs, publish them and verify the actual active roster. |

Module names are suggestions. Keep Docker, HTTP, filesystem and time injectable so the planner and failure paths can run against fixtures.

### State and ownership

Use a private `.factory/runtime/` directory outside member and UI mounts. Write files atomically, restrict directories to the operator and use mode `0600` for private files.

| File | Contents |
| --- | --- |
| `installation-id` | Stable random identifier created by setup. Label new owned resources with `factory.installation` in addition to existing role, route and management labels. |
| `applied.json` | Schema version, last committed generation, shared configuration fingerprints, image IDs by profile or recipe, active routes, owned container IDs, runtime fingerprints, host and live role digests, retired routes and generated output revisions. |
| `pending.json` and a temporary operation directory | Operation ID, phase, expected IDs, affected routes, previous and candidate files, rollback references and completed actions. Write intent before each irreversible step and verify its effect before advancing. |

- Keep role backups only for the pending operation. Never persist raw Docker inspect output, environment values, tokens, private keys or task content in the journal. Keep private comparisons out of CLI output, labels and UI. Remove temporary backups after successful cleanup.
- Inspect actual Docker state on every run. Compare IDs, labels, expected names, network and canonical mount sources with the installation record. Never delete a container solely because it matches `factory.managed=true`, a name prefix or a missing YAML key. Report unexpected or ambiguous resources. Only retire routes present in the last applied roster.
- Keep existing fixed names and port for this phase. Multiple concurrent factories on one daemon are outside scope. An ownership mismatch must stop the operation. Reject route or data paths that escape the installation, including symlink escapes. Reject inconsistent or unsupported state versions.
- Serialize installer, apply, recovery and deletion with one exclusive lock. Record process ownership and detect a stale lock without guessing from age alone. A second writer exits with the active operation and recovery guidance. Preview reports an operation in progress. Preserve emergency stop behavior and prevent an interrupted apply from automatically starting a stopped factory.

### Validation and action selection

Validate the complete desired team before any mutation. Reuse strict YAML and environment validation, require at least one member and reserve `nginx`, `ui` and any generated companion names. Check route collisions across all generated resources. Check readable inputs and role size. For optional `flow.yaml`, validate unique stage IDs, owner semantics, member references and explicit transition targets. Preserve human ownership and gates. A member can exist without a stage.

| Observed difference | Action |
| --- | --- |
| Same runtime, role and membership | Keep. Leave unrelated stopped or unhealthy members untouched and report them. Block if a required shared change cannot be verified. |
| New route with no prior state | Create with closed task admission, check readiness and publish. |
| Retired route with matching retained state | Restore only with explicit reuse. Check for unfinished tasks and role drift before activation. |
| Active route missing, stopped, foreign or damaged | Report drift. Use installer repair for missing or stopped resources. Block any change that depends on an unavailable member. Never adopt a foreign resource automatically. |
| Role content alone changed | Compare host and live roles as described below. No container replacement. |
| Model, tools, image profile, effective mount path, Git settings, limits or engine settings changed | Replace only the affected runtime or companion. Combine role changes into the same drain. |
| Previously active route removed | Drain and withdraw, then retire after successful publication. |
| Workflow alone changed | Update applied workflow and UI snapshot. Keep all workers and nginx running. |

Use the same normalized runtime comparison for install and apply. Include effective environment, mounts, image identity, profile and relevant capability values. Exclude the role file's **contents** from the container fingerprint. Its bind source path still matters. Preserve sensitivity to key-file content and other runtime inputs. Compare effective defaults identically to omitted defaults.

Pin unchanged profiles to their installed image IDs. Use those IDs for new members sharing a profile, even if a mutable tag has moved. Resolve a newly requested profile or changed custom recipe once in preflight, validate it and launch by resolved ID. List all users of a changed shared recipe. Build failures must occur before draining. An unavailable pinned image requires explicit repair. Do not rebuild the UI or upgrade shared images during routine changes.

Preserve a nonempty workspace when Git settings change. Warn that changing `git_repo` does not switch an existing checkout. Review the [entrypoint](../docker/team-member/docker-entrypoint.sh) handling of persisted SSH keys so disabling access or changing credentials cannot silently reuse a stale factory-installed key. Never erase user files or reset a checkout.

## 5. Role changes and conflict handling

Today [config.mjs](../tools/install/config.mjs) hashes the role mount contents, while the entrypoint seeds `/data/pi-agent/AGENTS.md` only when missing. A recreated worker can still use its previous role. The [Pi runner](../docker/team-member/src/pi-runner.ts) reads the effective file for each new task, so a verified document update is sufficient for a text change.

Reuse the authenticated `GET` and `PUT /v1/<route>/files/agents-md` contract and the [document renderer](../docker/team-member/src/documents.ts). Extract one canonical role normalization algorithm. Normalize line endings, remove only the recognized pointer lines and valid managed lesson block, trim trailing newlines and preserve meaningful Markdown whitespace. Reject malformed markers, invalid UTF-8, NUL, empty roles and effective documents above 256 KiB. Regenerate critical lessons from the member's database and append each pointer once. Use common fixtures if the installer and worker cannot share the same module directly.

### Decide which instructions win

Compare the normalized host file and live role against the last committed pair of digests. A live override exists whenever the live role differs from the last applied host role, including an override previously chosen by the operator.

| Situation | Decision |
| --- | --- |
| Host and live role are equal | Record agreement when needed. Skip the write. |
| Host is unchanged, live differs | Preserve the live override and show it in the preview. Do not restart QA or copy the override to the host. |
| Host changed, live still equals the previous host role | Apply the host text during the drain. |
| Host changed and a distinct live override exists | Block with the route and both resolution options. Never silently discard an API edit. |
| No baseline and different copies on migration or restore | Require an explicit selection. A genuinely new member seeds from its designated file. |
| Only lessons or pointers changed | Leave the role alone. Preserve the current server-managed content. |

`--role-source qa=file` explicitly pushes the source role. `--role-source qa=live` accepts the current override and records the current host digest so the next run is stable. To make the override canonical, the operator can later edit the host file to match. A path change, environment change or image replacement must still honor this table.

Add a revision to the document read response, for example an ETag over the effective document. Support conditional writes with `If-Match`. Compare and replace in one serialized operation after reading the request body. Return `412` on a stale revision. Preserve older API clients outside lifecycle operations. Read back the stored role and validate its normalized text, lessons and pointers. Never log document bodies or overwrite a later edit during rollback.

## 6. Member admission and draining

Implement the following in [server.ts](../docker/team-member/src/server.ts), [db.ts](../docker/team-member/src/db.ts) and [worker.ts](../docker/team-member/src/worker.ts). The current `Worker.shutdown()` aborts active work. Call shutdown for lifecycle changes only after the drain is complete.

| State | New task submissions | Previously accepted work |
| --- | --- | --- |
| Ready | Accept normally | Execute normally |
| Draining | Reject new work with `503`, code `member_draining` and `Retry-After` | Finish queued and running tasks with the original role |
| Held | Reject new work until publication or rollback | No running or queued tasks. Startup of a staged candidate cannot claim work. |
| Retired | Route absent | History and private data retained |

1. Add a side-effect-free, bearer-authenticated `GET /v1/<route>/lifecycle` exposing protocol version, state, queued and running counts, current task ID and revision. Keep existing status fields compatible. Add admission state to status for the manager and dashboard. Liveness stays healthy while draining.
2. Provide idempotent begin-drain, hold and resume operations scoped to an operation ID. Keep lifecycle mutations private to the host CLI. One implementation is a local Unix socket inside the member reached by a fixed `docker exec -i` helper. Use the same document service for conditional writes to held or unpublished candidates. No public admin routes, host Docker socket, shell interpolation or arbitrary commands from YAML. The ordinary member token alone must not grant lifecycle control.
3. Persist the admission state and operation ID in SQLite metadata. Check admission in the same transaction as the final task insertion, after the request body arrives. If an idempotency key already exists, return the original task even while draining. Preserve status, reads, wait and cancellation. From the start of draining, return a retryable conflict for external role writes and critical lesson publication on that route. Check the gate at write time. Other routes and read-only lesson views remain available.
4. Continue claiming queued tasks while draining. Hold only after both counts are zero, the runner is idle and task cleanup is finished. Persist the hold across restarts. A new candidate must start held before listening or starting its worker. Make this initialization one-time so a normal later restart does not reapply a completed hold.
5. On timeout, resume every route held by this operation, leave existing assignments intact and clean up staged additions. Never auto-cancel tasks. If a member becomes unreachable, record pending recovery and avoid guessing whether its queue is empty. A different operation cannot clear another operation's hold.

On retirement, finalize the hold as an inactive identity with no pending operation before removing its container. An explicit restore claims that identity in the held state. Retain the last role digests in the retirement record. Preview compares them with the desired file and marks live verification pending. After held startup, verify the retained role and empty queue before publishing anything. Leave the member retired if verification fails. A failed first creation must also leave a known recovery path for any newly seeded data, so retrying the same addition never requires manual directory deletion.

## 7. Apply sequence and recovery

Treat an apply as an ordered set of recoverable steps. Docker, local files and HTTP do not share a transaction. The committed generation in `applied.json` determines whether recovery reverses the attempted change or finishes publication.

1. **Preflight.** Lock, check for unfinished operations, validate the full input set, verify ownership, plan and resolve required images. Prepare candidate map, workflow and UI snapshot. Save previous generated outputs and record intended actions. Check input fingerprints again after long builds or drains.
2. **Stage additions.** Create only required directories, networks and engines. Start new or restored members held. Probe them locally before routing. Keep staged additions out of manager discovery. If a new member fails, leave all existing workers serving.
3. **Drain affected routes.** Pause submissions only to members receiving instruction changes, replacements or retirement. Wait for all affected members before replacing any. Recheck role revisions, task counts, container IDs and the expected generation. Save the previous role for each pending write.
4. **Replace safely.** Temporarily return a retryable maintenance response for replacement routes during cutover. Withdraw retiring routes. Let old nginx workers finish outstanding requests before releasing upstream addresses. Stop the old member gracefully, verify it is stopped and rename it to a unique rollback name. Keep its original container and image until commit. Never run two workers on one data directory. Start the new member under its canonical name with the original mounts and admission held.
5. **Verify candidates.** Apply pending document changes once, including combined replacements. Check Docker health, model readiness, requested model, tool flags, Playwright readiness when enabled, expected role and engine readiness. Validate actual container image IDs. Use bounded probes and existing timeout settings. No model task is needed for routine health checks.
6. **Publish and verify.** Activate the final nginx routes, validate gateway behavior, switch UI generation and publish manager discovery as described below. Keep changed routes held until checks pass. Confirm the full roster, active workflow and live instructions agree. Avoid any gateway reload for text-only changes.
7. **Commit and resume.** Atomically advance `applied.json`. Resume surviving held members and verify admission. Stop and remove retired containers and obsolete rollback containers by verified ID. Retain per-route data and retirement records. Finalize companion cleanup, remove transient backups and clear the journal last. Report changed, kept and retired routes and any follow-up required.

For companion-enabled members, start the dedicated engine before its worker. Stop workers before engines. Preserve owned engine cache for recovery. On disablement or retirement clean up only the route's obsolete networks, sockets and companion according to phase 14. Never issue host-wide prune operations.

### Failure handling

| Failure | Required outcome |
| --- | --- |
| Validation, image build or ownership conflict | No running member changed. Report the failing input or resource. |
| Failed addition or drain timeout | Undo staged resources, release acquired holds and leave the previous roster active. Preserve any newly created user data. |
| Failure before commit, including a rejected UI snapshot or bad gateway probe | Stop failed candidates, restore names, engines and original containers, restore previous roles conditionally and republish the previous files. Revalidate routes before releasing holds. |
| Crash, lost Docker connection or failed rollback | Keep the journal and backups. Block another apply and print `.factory/team.sh recover`. Recovery inspects actual IDs and state before retrying each step. |
| Failure after commit | Finish resuming and cleaning up the committed generation. Never revert a member that may have accepted work under its new role. |

Rollback restores service configuration and routing. It must not rewind the SQLite database, completed tasks, workspace files, lessons or user-edited YAML. If state is ambiguous, keep affected routes held, preserve evidence and report exact remaining actions. Do not silently declare success. Document manual recovery for lost containers or incompatible data migrations.

## 8. Keep shared services current

### Gateway

- Replace the single-file nginx bind with a dedicated read-only configuration directory. Atomic replacement of a file inside that directory must be visible to the running container. Keep backups and staged files outside nginx's active include pattern.
- Separate nginx runtime settings from the generated route configuration hash. Validate candidate configuration with `nginx -t` in the correct network and mount context. Activate atomically, reload with `nginx -s reload` and verify traffic on fresh connections. Reload after replacing an upstream even if its route text is unchanged, because its IP can change.
- Check authenticated status, rejection without credentials, public health, absence of retired routes and uninterrupted requests to unaffected routes. Preserve authorization forwarding, long-poll timeouts and loopback-only exposure. Restore the last working configuration if a reload or probe fails.

### Manager

- Keep `.factory/members-map.yaml` authoritative. Include a generation and reference to the matching applied workflow copy. Stage that complete workflow before switching the map atomically. Editable `flow.yaml` may already describe a future team, so delegation must use the last published workflow. Preserve full workflow fields and human gates.
- Update [manager-AGENTS.md](../templates/manager-AGENTS.md) to reread the map before assigning work, use the live document API for effective instructions, honor draining responses and retry with the same idempotency key only if the assignment remains valid. Never reroute a task automatically or assign a human stage to a bot.
- Preserve custom project-root `AGENTS.md`. Report a stale manual roster and provide upgrade instructions for existing managers. Avoid making a hand-edited table a second source of truth.

### Dashboard

- The current [UI server](../ui/server/index.mjs) loads one snapshot and constructs one poller at startup. Publish complete, sanitized, versioned snapshots under the existing read-only UI mount. Switch a small manifest atomically. Validate all files and the expected revision before replacing the in-memory snapshot and poller together. Keep the previous pair on error.
- Refresh the live member allowlist, status polling, lesson routes and document views. Stop old polls, discard late responses and remove retired members from caches. Recheck configuration on manual refresh and within the existing periodic refresh interval in [App.tsx](../ui/src/App.tsx). Handle a retired member whose details are open.
- Verify the expected generation and exact route set at `/api/ui/config` through nginx with Basic auth. Confirm unauthorized requests still fail. Keep role viewers backed by live documents. Show draining and temporarily unavailable states separately. Never expose lifecycle credentials, private paths or Docker access to the browser.

## 9. Installation, migration and emergency scripts

**Fresh installation.** Create the installation identity, lifecycle-capable workers, gateway directory mount and reloadable UI during setup. Commit the initial roster only after verification. A first `team.sh plan` immediately afterward must report no changes.

**Existing installation.** Provide a documented migration through `.factory/install.sh` before using routine apply. Support `.factory/install.sh --plan` in an installed home to preview required restarts, potential downtime and conflicts without building images. Accept the same per-route conflict choices as `team.sh`. Keep pending team edits separate from the migration.

1. Establish ownership from existing labels, expected names, installed map and canonical mount sources. Do not infer retired members from an arbitrary directory or trust a global label alone. Preserve the existing review key and all member state. Resolve unknown role baselines with the same per-route options before replacing anything.
2. Legacy members cannot enforce the new admission protocol. Schedule a one-time maintenance window. Pause submissions at the gateway, let in-flight submissions finish, quiesce direct clients and check queued and running work until idle. If this cannot be established, abort and restore service. Never force-remove an active legacy worker.
3. Upgrade only components requiring a new image or mount. Convert legacy comparisons by inspecting effective configuration. A new hash format or installation label alone must not trigger fleet-wide recreation. Record verified legacy IDs until the next required replacement can add the label. Expect a one-time gateway restart for the directory mount and UI upgrade for live snapshots.
4. Verify data, live documents, lessons and roster before resuming. Record the baseline and demonstrate that reinstalling unchanged inputs and applying the same team again cause no further replacements. Provide the manager template changes for manual merge into customized projects.

**Stop and delete.** Update [stop.sh](../stop.sh) and [delete.sh](../delete.sh) to target only the identified installation, including staged resources. Replace the documented copy-anywhere emergency script with an installation-specific launcher that resolves the original factory home. Document how to replace older copies that use daemon-wide labels. An emergency stop must signal any active writer to stop progressing, leave a durable recovery point and keep the factory stopped. Recovery after emergency stop requires an explicit restart through the installer. Full deletion remains a separate destructive operation. Refuse it during an active or unresolved apply. After verified owned-resource removal, clear the additional runtime state along with existing generated data.

## 10. Delivery order

Each increment should include automated tests. Keep routine apply disabled until draining, recovery and publication are wired together.

1. **Discovery and preview** — Extract the planner, read-only inspection, ownership checks, versioned state and CLI. Exercise comparisons against existing installer fixtures.
2. **Worker behavior** — Add admission state, idempotent controls, read-only lifecycle inspection and conditional role edits. Prove that accepted work finishes with the previous role.
3. **Runtime changes** — Implement held startup, create, restore, replace, retire, locking and journal recovery with a fake Docker client. Include combined instruction and capability edits.
4. **Publication** — Implement graceful gateway updates, applied workflow discovery, live UI generations and manager guidance. Exercise partial failures across all three outputs.
5. **Rollout** — Integrate installer migration, emergency scripts and the disposable smoke test. Update [README](../README.md), [installation guide](../INSTALLATION.md), [technical details](../TECH_DETAILS.md), [member API guide](../docker/team-member/README.md), example YAML and manager template. Replace obsolete instructions that every role or roster change requires reinstalling.

## 11. Verification and definition of done

### Automated coverage

| Test area | Required cases |
| --- | --- |
| Planner and CLI | Correct action and reason for every row in section 4, stable ordering, input validation, option errors, no-op behavior, no writes during preview, no secret values in output or error paths |
| Identity and image resolution | Legacy adoption, foreign names and labels, orphaned data, route reuse, moved tags, missing images, profile sharing, incompatible custom image, install and apply using the same comparison |
| Member tasks | Request body arriving across the drain boundary, duplicate idempotency key, queued work, active cancellation, timeout, restart during hold, two operation IDs, no task claimed by a held worker |
| Documents | All conflict decisions, conditional write race, malformed or oversized roles, managed lessons exactly once, live-only edits surviving restart, combined role and Playwright replacement |
| Recovery | Inject failure before and after each journaled action, including after commit but before resume. Repeat recovery twice. Verify no duplicate workers, unintended starts, lost accepted tasks or leaked temporary resources |
| Services | Syntax failure, upstream IP change, stale poll response, invalid manifest, UI authorization, removed route access, manager generation mismatch and rollback |
| Scripts | Fresh setup, upgrade of a legacy fixture, simultaneous writers, interrupted apply, copied emergency launcher, stop and restart, full deletion leaving unrelated resources intact |

Use temporary directories, fake Docker and HTTP clients, a deterministic runner and a controllable clock for routine tests. Run the following from the source checkout after implementation with package dependencies installed and Node 24 for the member and UI packages.

```sh
set -e
for script in install.sh team.sh stop.sh delete.sh docker/team-member/docker-entrypoint.sh
do
  bash -n "$script" || exit 1
done
node --test tools/install/*.test.mjs
(cd docker/team-member && npm run build && npm test)
(cd ui && npm run build && npm test)
```

### Disposable end-to-end test

Use an isolated Docker environment and a disposable copy of the source. The first installer relocates files and removes the clone's Git metadata. Never use a developer checkout or a running user's factory as the fixture.

1. Install developer and QA. Record container IDs, start times, task IDs and known workspace files. Add an approved critical lesson and a document override. Start long tasks and continuously check gateway status and wait requests.
2. Add architect while both existing members work. Verify unchanged developer and QA IDs and start times, no failed requests or interrupted tasks, and a working new route in the gateway, manager map and UI.
3. Queue a second QA task. Edit only QA's role and apply. Verify old tasks used the previous instructions, a racing new submission received the documented response and a subsequent task reads automation QA instructions. Verify the same QA container, data, lesson and pointers.
4. Change QA's role again and enable Playwright together. Verify only QA is replaced, its new role is effective, the browser works and the workspace and history persist.
5. Attempt to retire architect with a remaining workflow reference. Verify no changes. Fix the flow, retire while busy, confirm the last task finishes, then check route withdrawal, manager and UI removal and retained data. Restore explicitly and verify the same history.
6. Repeat apply without edits. Confirm no writes or restarts. Repeat with failed readiness, a document conflict, a drain timeout and a killed apply process. Verify recovery and uninterrupted unrelated routes.

Record commands, results, redacted before-and-after IDs, observed request failures and any skipped environment-dependent checks. Phase 16 is complete when these scenarios pass, the upgrade path is documented and routine changes need neither a full reinstall nor a factory-wide stop.

### Acceptance results

The automated commands above passed on Node.js 24.22.3. All five shell scripts passed syntax checks. The installer passed 98 tests, the member passed 35 and the dashboard passed 19. Both builds succeeded.

The first Docker run on `c271d72` exposed blocked wait requests in the test harness and a failed rollback when an old container reused its startup operation ID. A cold Playwright installation could also exceed the original 60-second readiness timeout. The final run used asynchronous waits, persistent one-time startup operation tracking and the configurable Docker health timeout.

The following commands passed in a disposable copy with `DOCKER_HOST` set to a separate test daemon, `DOCKER_CONTEXT` unset, dummy credentials and a local mock provider. The first command checks the harness settings. The second runs the scenarios.

```sh
FACTORY_SMOKE_DISPOSABLE=1 node tools/install/smoke-phase16.mjs --check
FACTORY_SMOKE_DISPOSABLE=1 node tools/install/smoke-phase16.mjs
```

| Member | Container ID prefixes | Observed result |
| --- | --- | --- |
| Developer | `4c9280a59cef` throughout | All 2,292 status requests succeeded. Both developer and QA waits stayed open through the nginx reload when architect joined. |
| QA | `1223277bb75b` through the role edit, then `646345c8cb71` with Playwright | The running and queued tasks finished under the old role. A racing submission received the expected HTTP 503. The next task used the new role. The workspace and task history survived replacement. |
| Architect | `9e62bf895f83` before retirement, then `2b8c7e6b629d` after restore | A workflow reference blocked retirement. After reassignment, the last task finished before withdrawal. Restore preserved its history and workspace. |

Failed readiness rolled back to the original QA container. The document conflict, drain timeout, interrupted apply, repeated recovery and no-op checks passed. The test used nonprivileged containers. Separate fixture tests covered Debian QA with an isolated Docker engine. The privileged Docker-in-Docker companion was not launched.
