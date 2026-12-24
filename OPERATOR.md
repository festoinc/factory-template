# Operator Guide

This guide is for the human operator of the factory host. It covers installation,
upgrades, host paths, public gateway/proxy setup, exporting a manager bundle,
SSH provisioning, stop, recovery and deletion. Manager behavior is covered by
[MANAGER.md](MANAGER.md); shared endpoint details are in [API.md](API.md).

## Installation and host layout

Follow [INSTALLATION.md](INSTALLATION.md) for first installation and the
interactive setup. After the first `./install.sh`, the project root is a regular
non-git directory containing only the manager `AGENTS.md` and the hidden
`.factory/` factory home (unless the operator added project files). All factory
source, configuration, state and data live under `.factory/`:

- `.factory/members-map.yaml` and immutable
  `.factory/workflows/generation-<N>.yaml` — published committed generation.
- `.factory/runtime/` — private installation identity, applied state, source
  manifest, writer lock and operation journals (`0700`/`0600`).
- `.factory/ui-data/` — versioned UI snapshots plus
  `generation.json` (live committed generation metadata used by the
  authenticated compare endpoint).
- `.factory/members/.lesson-review-key`, `.factory/members/.training-manager-key`
  and `.factory/members/.training-ui-key` — host-only secrets (`0600`) outside
  every member mount; preserved across restarts, reinstalls, upgrades and team
  applies and never included in bundles.
- `.factory/nginx/conf.d/members.conf` — generated gateway configuration.
- `.factory/members/<route>/{workspace,data}` — member workspaces and data.
- `.factory/.env`, `PROJECT.md`, `how_to_work_with_tasks.md`, `roles/`,
  `flow.yaml`, `global_config.yaml` — inputs and secrets.

Never run `install.sh` from a fresh checkout over an existing project; use the
upgrade procedure below or `.factory/install.sh` for an explicit shared change.

## Routine team changes and upgrading

Routine changes (roles, routes, flow, `--restore`, role conflict choices) use
`plan` then `apply` from the project root:

```sh
.factory/team.sh plan
.factory/team.sh apply
```

After a successful apply, refresh any exported manager bundle (see below) and
have the manager compare its generation before delegating new work. If an apply
is interrupted, run `.factory/team.sh recover` under the same installation
lock; never edit or delete `.factory/runtime/pending.json` or operation
directories manually.

In-place upgrades from a separately obtained, pinned release use:

```sh
./upgrade.sh --target /path/to/project/.factory --plan
./upgrade.sh --target /path/to/project/.factory --apply
```

Upgrades preserve project-root `AGENTS.md`, `.env`, `PROJECT.md`,
`how_to_work_with_tasks.md`, roles, flow, custom image recipes, keys, member
workspaces/data, retired routes and review state. The explicit managed release
list ships new files such as `manager.sh`, `MANAGER.md`, `TRAINING.md`, `OPERATOR.md` and
`API.md`; preview shows every add/update and local modification. See
[INSTALLATION.md](INSTALLATION.md#upgrading-an-installed-factory-in-place).

## Gateway, HTTPS and proxy setup

The installer binds the gateway to loopback only: `http://127.0.0.1:9000`. Keep
that loopback URL for local managers, internal health checks and direct host
use. To let a manager on another host reach the gateway, put an operator-managed
TLS reverse proxy or tunnel in front of the loopback gateway and expose only the
gateway over public HTTPS (for example `https://factory.example.org`):

- Terminate TLS at the proxy; forward `Host`, `X-Forwarded-*`,
  `Authorization`, long-poll timeouts (at least 180s) and streaming-safe JSON
  responses to `http://127.0.0.1:9000`.
- Do not expose the UI Basic-auth login, Docker socket, member ports or host
  filesystem over the public proxy. Only `/v1/...` member APIs and
  `/api/manager/generation` are needed by the exported manager.
- Preserve current health checks and `127.0.0.1:9000` behavior locally.
- Supplying a public HTTPS gateway URL changes the exported map only; the
  factory's committed `members-map.yaml` keeps its loopback gateway value.

## Exporting a manager bundle

Run from the factory host as the operator:

```sh
.factory/manager.sh export \
  --base-url https://factory.example.org \
  --output /path/to/manager-workspace/manager-bundle
```

Omit `--base-url` for a local manager to use the default
`http://127.0.0.1:9000`. The explicit URL must be `https://` (or loopback
`http://`) with no credentials, query string or fragment.

Export reads exactly one verified committed generation: it acquires the
installation writer lock, refuses pending operations or mixed generations, and
checks the map, immutable workflow and applied hashes. It writes an explicit
file list (`manifest.json`, manager-facing `members-map.yaml`, the referenced
workflow, `PROJECT.md`, `how_to_work_with_tasks.md`, `MANAGER.md`, `API.md`, `TRAINING.md`)
into a fresh private sibling staging directory (mode `0700`; files `0600`) and
publishes atomically. It never copies `.env`, provider credentials, UI
credentials, SSH keys, lesson review keys, training manager/UI keys, runtime
state, roles containing secrets or member data. Source symlinks and symlinks in any output path component
(including missing nested outputs) are refused, as are outputs inside the
factory home or containing the factory home.

The output directory is the **refreshable bundle directory**. The bundle never
contains `MEMBER_API_TOKEN`, `TRAINING_MANAGER_KEY`, `TRAINING_UI_KEY`, the
lesson review key, `.env`, UI credentials, SSH keys or training history. Keep the
manager's customized `AGENTS.md` outside it (for example in the manager
workspace root next to `manager-bundle/`). An existing output is accepted only
when it is an empty directory or a verified prior bundle: exact allowed file
list, no extra/missing/edited files, no symlinks, and every file matches the
byte size and SHA-256 in its `manifest.json`. Non-empty unrelated/tampered
directories and outputs containing `AGENTS.md` are refused untouched; export
rechecks the target and prior bundle verification immediately before
publishing. It never scans or renames/removes unrelated sibling `.stage-*` or
`.backup-*` directories based on names.

For a new (non-existent) target, the staging directory is renamed into place.
For an existing empty target or a refresh of a verified prior bundle, the
staging directory and existing directory are swapped with an atomic directory
exchange (supported via `mv --exchange`/`renameat2` on Linux); if atomic
exchange is unavailable export fails safely with the previous bundle/target
intact. Interruption before exchange leaves the old bundle untouched;
interruption after exchange leaves the complete new bundle at the output path
(never a missing-output window), with only the exact private staging directory
of that invocation left for cleanup. Export failures clean only its own exact
staging path. On the manager side, verify every exported file against
`manifest.files` (paths, byte sizes and SHA-256) and compare the generation
before delegating. During apply cutover, rollback or recovery the live
generation endpoint returns `503` until a verified committed generation is
published.

After a successful team change, update the exported bundle with a fresh
`.factory/manager.sh export` and instruct the manager to verify the exported
file manifest hashes, re-read `members-map.yaml` and the newly referenced
workflow, and compare its generation. Local and remote managers both verify
using the authenticated compare endpoint `GET <base_url>/api/manager/generation`
with `Authorization: Bearer <MEMBER_API_TOKEN>`; remote managers compare
against `manifest.json`, local managers compare against the committed
`.factory/members-map.yaml` and its referenced workflow hashes. Stop delegation
if they differ; wait and retry on `503` during cutover/recovery.

## Token and SSH handoff

Supply `MEMBER_API_TOKEN` to the manager separately from the bundle, using the
manager's environment/secret store (for local managers it is in
`.factory/.env`; for remote managers copy/transfer it out of band and never put
it in the bundle or `AGENTS.md`). The shared token can submit tasks and edit
per-member documents even though the exported bundle itself is read-only.

Training decisions additionally require `TRAINING_MANAGER_KEY` (sent as the
`X-Training-Manager-Key` header on `POST /v1/<route>/tasks/<id>/review`). The
installer generates it once in `.factory/members/.training-manager-key` (mode
`0600`) and members store only `TRAINING_MANAGER_HASH`. Only the manager
credential goes to managers: provision it to local/remote managers separately
from the bundle, never in `AGENTS.md`, task messages, logs, browser responses
or shell arguments. Do not give managers the separate UI `TRAINING_UI_KEY`
(`.factory/members/.training-ui-key`; only the `factory-ui` service receives it
for route-scoped toggle/undo authorization) or the lesson review key. If a key is rotated by deleting its host file, run an
explicit `.factory/install.sh` to recompute member/UI verification material;
saved training toggle choices, history and published role edits are preserved.
Existing installations gain the new keys during `.factory/install.sh` upgrade
without resetting their persisted training state.

Direct workspace access for installations that need it is optional and
operator-provisioned: create/distribute SSH keys and authorized_keys or Git
deploy keys outside the export, and pass only Git commit references/branches
through work handoff. Never add SSH keys to the manager export or docs. Git
commit references are the default handoff mechanism.

## Training controls, history and recovery

Each member has one persisted **Training** setting controlled only by the
dashboard user on that member's card at `/ui/members`. Defaults are **On** for
brand-new member databases and **Off** for existing pre-training databases
migrated by the installer/upgrade. There is no global toggle, quota, expiry or
new `.env`/`global_config.yaml` setting. One switch changes only its member and
uses the live setting revision so concurrent changes refresh rather than
overwrite. Turning Training off stops future automatic role edits immediately
(including queued, running or pending assignments from that interval) while
preserving published changes, review history, pending human lesson decisions
and the ability to undo. Turning it back on applies only to new assignments;
earlier pending work is never revived. If a saved toggle or history must be
preserved, do not delete member `data/`; install, upgrade, `team.sh apply` and
key rotation all keep the SQLite state.

The same card shows compact review counts and expandable **Training history**
(newest-first, lazy, with **Load older reviews** / **Load all older**). Each
review expands to show date, source task, observation, rationale, acceptance,
evidence, exact role diff for changes, publication state, later checks and
reversal history; no-change decisions keep their rationale equally accessible.
**Undo** is offered on applied changes even while Training is off. It previews
the affected text, confirms that specific reversal, reads the current live role
revision, and preserves unrelated later edits, approved critical lessons and
pointer lines. Overlapping later edits return a conflict with no mutation;
stale revisions or conflicts explain what happened and refresh without
overwriting unrelated work. Original decisions are never deleted or rewritten.

Interrupted publications and pending reviews are shown with actionable
explanations. Pending reviews clear on the manager's next check or when the user
turns Training off. On restart/lifecycle recovery the member reconciles
publication journals: already-published edits are confirmed, edits whose
training interval ended are marked unapplied, and conflicting or unresolved
entries are surfaced in the summary/detail for operator or manager inspection;
do not hand-edit role files or delete history to "fix" them. The UI backend
proxies training reads with the member bearer and proxies only the user toggle
and undo with the route-scoped `TRAINING_UI_KEY`; it never exposes manager
review submission, raw member errors, full document contents from history or
server secrets to the browser. Mutations require the authenticated same-origin
JSON dashboard request.

## Updating an existing manager

1. Upgrade the factory and refresh any remote bundle with `.factory/manager.sh
   export`. Export verifies the old file list for a version 1 bundle before
   replacing it with version 2, which includes `TRAINING.md`. If a custom
   manager validates an explicit file list, add `TRAINING.md` to it. Verify
   its hash with the other files without injecting the text into the prompt.
2. Keep the customized `AGENTS.md` outside the bundle. Replace any inline
   training workflow with just the **Per-member training** section from
   [the local template](templates/manager-AGENTS.md#per-member-training) or
   [the remote guide](MANAGER.md#per-member-training). Preserve all other
   project instructions. Reload the manager session to pick up the change.
3. Use the ordinary member bearer to check the switch. Only enabled bots
   require the manager to read `TRAINING.md` and use the separately supplied
   `TRAINING_MANAGER_KEY` for review submissions. Lessons still require human
   approval regardless of the switch.

## Stop, recovery and deletion

- Emergency stop launcher: copy `.factory/emergency-stop.sh` to a safe path
  such as `~/factory-stop.sh` (it embeds this factory home and targets only
  this installation). It stops nginx, UI, member workers and dedicated engine
  companions gracefully, preserves data/cache and leaves the emergency-stop
  marker; recovery/apply is refused until an explicit `.factory/install.sh`
  restart clears it.
- `.factory/stop.sh` stops this installation's containers in order and
  preserves data/engine cache.
- `.factory/team.sh recover` reconciles an interrupted team apply under the
  lock (rolls back pre-commit or finishes committed cleanup). `upgrade.sh
  --target ... --apply` performs recovery for an interrupted source upgrade.
- `.factory/delete.sh` is destructive and refuses during active/unresolved
  applies. It removes only this installation's containers/networks and factory
  runtime data (`members/`, `nginx/`, `ui-data/`, `members-map.yaml`,
  `workflows/`, `runtime/`), preserving factory source/config/inputs,
  project-root `AGENTS.md`, unrelated Docker resources and images. Run it only
  on explicit user request.

See [TECH_DETAILS.md](TECH_DETAILS.md) for internals and [API.md](API.md) for
exact authenticated gateway endpoints.
