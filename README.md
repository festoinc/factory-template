# Local Agent Factory

**Spin up your own AI software factory in minutes.**

Local Agent Factory turns a single Docker host into a small, organized software team. A manager agent plans the work, specialized AI "employees" execute it, and you stay in control of the decisions that matter.

Every team member gets its own isolated environment, its own persistent memory, and its own role instructions. Give each one exactly the skills and tools it needs — whether that is coding, research, testing with a real browser, or working with Git.

## Quick start

For a new factory, [prepare the configuration and run the installer](INSTALLATION.md).

For a running factory, edit `.factory/global_config.yaml`, the affected files in
`.factory/roles/` and any affected stages in `.factory/flow.yaml`. From the project root, run

```sh
.factory/team.sh plan
# Review the affected routes, then apply the change.
.factory/team.sh apply
```

Changing a role under the same route preserves its history. Replacing a route
creates a separate identity and retains the old member's data. See the
[worked example and retry instructions](INSTALLATION.md#changing-a-running-team).

### Run the manager on a separate host

Export one verified committed generation into a read-only manager bundle with
`.factory/manager.sh export --base-url https://factory.example.org --output
./manager-bundle` (omit `--base-url` for the local loopback default). The
manager verifies the exported files against `manifest.json` hashes, compares
the generation with the authenticated `GET /api/manager/generation` endpoint
before delegating, and refreshes the atomic bundle after each successful team
change (wait/retry on `503` during apply cutover/recovery). See the split guides: [MANAGER.md](MANAGER.md) for
the manager's `AGENTS.md` basis (roster discovery, delegation, task status,
human gates, evidence, verification, escalation), [OPERATOR.md](OPERATOR.md) for
installation, upgrades, host paths, proxy/TLS, export, optional SSH, stop,
recovery and deletion, and [API.md](API.md) for the shared authenticated API
reference including task lifecycle and the three per-member document endpoints
with `If-Match` revision conflicts.

### Upgrade an installed factory in place

To update the factory source and run its migration, obtain the new release as a
separate checkout or archive (never copy it over the existing project) and run
its `upgrade.sh` against the installed home:

```sh
./upgrade.sh --target /path/to/project/.factory --plan
# Review source files, images, services, downtime and role conflicts.
./upgrade.sh --target /path/to/project/.factory --apply
```

`--plan` is read-only and works for pre-manifest installs (including
pre-`team.sh` and `c271d72` layouts without Git); it reports unknown versions,
matches known release hashes, flags local modifications and supports the same
`--role-source ROUTE=file|live`, `--restore ROUTE` and `--drain-timeout` options
as the installer. `--apply` holds the writer lock, journals original source
files, replaces only the explicit managed release file list, runs the existing
migration/bootstrap retry and records the installed source revision separately
from the last successfully applied revision in `runtime/applied.json`. Project
`AGENTS.md`, `.env`, project/task instructions, roles, flow, custom image
recipes, keys, member workspaces/data, retired routes and review state are
preserved. A second `--plan` after success reports no changes. If an upgrade is
interrupted, re-run the same `--apply` from the external release to recover the
previous source before commit or finish cleanup after commit. See
[INSTALLATION.md](INSTALLATION.md#upgrading-an-installed-factory-in-place).

## Why Local Agent Factory?

- **Real separation between team members** — each employee runs in its own container with a private workspace and persistent data, so their work and context never collide.
- **Customizable skills and tools** — each role has its own instructions, model, workspace, and optional tools like Playwright or Git access.
- **One shared source of truth** — `PROJECT.md` gives the whole team the same project rules and context, while `flow.yaml` defines how an idea moves to production.
- **A manager that coordinates, not micromanages** — your Pi manager session delegates work, verifies results, tracks tasks, and escalates decisions back to you.
- **Humans in the loop** — mark steps as human-owned or add approval gates, so the manager never assigns your decisions to an AI employee.
- **Lessons learned** — members can propose reusable lessons. Review them at `/ui/lessons`, choose a severity and approve or reject each one. Approved critical rules apply to the member’s next task. Other approved lessons go into its private Markdown library.
- **Per-bot training you control** — each bot has its own **Training** switch on the Members page. Fresh bots start **On**; databases migrated from before training start **Off**. Switching one bot off stops future automatic role edits immediately while keeping past changes, history and human lesson decisions. Expand **Training history** to inspect rationale, exact diffs, evidence, later checks and reversals, and undo an applied change even while Training is off. Training is independent of lessons: lesson candidates still require explicit human approval, severity selection and rejection.
- **Visibility at a glance** — a clean local dashboard shows your workflow and the live health and current tasks of every team member.
- **Ready in minutes** — one install script wires up your members, routing, workspace isolation, and dashboard.
- **Change the team while it runs** — `.factory/team.sh plan` previews and `.factory/team.sh apply` drains, updates, replaces or retires members individually without stopping or recreating the rest of the factory.
- **A clean project folder** — after install, your project root holds only the manager's `AGENTS.md` (plus a hidden `.factory/` home for all factory files and state), with no factory git repository attached.
- **Yours, locally** — runs on your own machine, with local-only access and an MIT license.

## How it works

1. **Describe the project** — write down the goals, rules, and standards every employee should know.
2. **Plan your team** — choose the roles you need and the tools each one gets.
3. **Install** — the installer builds the images, creates the team members, and starts the local gateway and dashboard.
4. **Run the workflow** — the manager assigns tasks, checks the output, and brings you in at the gates you define.
5. **Evolve the team** — edit `.factory/global_config.yaml`, role files or `.factory/flow.yaml`, run `.factory/team.sh plan`, then `.factory/team.sh apply`. Add a member, update its instructions, replace its capabilities, or retire a route while unrelated members keep working. Retired identities keep their workspace/data and can be restored explicitly with `--restore`.

Your team persists between runs: workspaces, task history, and session records stay intact across restarts and redeploys. Each task runs in a fresh Pi session, so members start clean and rely on files and task messages for handoff.

### Training, review history and undo

Each member has one persisted **Training** setting on its card at `/ui/members`, and only the dashboard user changes it. New members start **On**; existing databases created before training was added migrate **Off**. A single switch changes only its own member and checks the live setting revision, so a concurrent change refreshes instead of overwriting it. Turning Training off stops future automatic role edits immediately, including queued or late reviews from the previous interval; turning it back on applies only to new assignments. Published changes, review history and pending human lesson decisions are preserved in both modes. There is no global training switch, quota or extra training setting in `.env` or `global_config.yaml`.

Expand **Training history** in place to load newest-first review summaries lazily; each row expands to show its date, source task, observation, rationale, acceptance, evidence, exact role diff (for changes), later checks and reversal history. **Undo** reverses one applied change against the current live role revision, previews the affected text, confirms the exact reversal, and works while Training is off. Unrelated later edits, approved critical lessons and pointer lines survive undo; overlapping edits return a conflict without overwriting anything. Interrupted publications or pending reviews are shown with recovery guidance, and restart reconciles journaled publications.

The manager checks each bot's live setting with the ordinary member token. It reads
[TRAINING.md](TRAINING.md) only for enabled bots. With training off, normal task
verification continues. **Lessons** still require human approval in either mode.

For an existing manager, replace only the old training instructions in its
`AGENTS.md` with the [three-line check](MANAGER.md#per-member-training).
Refresh any remote bundle and [provision the manager key](OPERATOR.md#token-and-ssh-handoff)
separately for review submissions.

Routine team changes do not require a full reinstall. Shared changes (provider, credentials, review key, shared `PROJECT.md`/task-guide seeds, or shared image/runtime upgrades) still belong to an explicit `.factory/install.sh` run; `.factory/team.sh plan` reports affected routes and blocks mixed applies safely. See [INSTALLATION.md](INSTALLATION.md) and [TECH_DETAILS.md](TECH_DETAILS.md) for lifecycle state, draining, recovery (`team.sh recover`), and the disposable smoke harness.

## Ready to build your factory?

👉 **[Go to the Installation Guide](INSTALLATION.md)**

Looking for the architecture, APIs, scripts, configuration, and internals? See **[Technical Details](TECH_DETAILS.md)**. Guides for operating and managing the factory are split into **[OPERATOR.md](OPERATOR.md)** and **[MANAGER.md](MANAGER.md)**, with shared endpoint details in **[API.md](API.md)**.

## License

MIT — see [LICENSE](LICENSE).
