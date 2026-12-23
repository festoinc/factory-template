# First Installation — Instructions for the AI Agent

You are helping the user install the Local Agent Factory for the first time.

**This is an interactive, consultative installation — not an autonomous one.** Every
step below involves decisions that belong to the user. Do not infer project details,
provider, models, member roles, human responsibilities, delivery flow, or tracking
setup from repository examples or templates. Ask, wait for the user's answer, repeat
the decision back, and get confirmation before continuing.

See `TECH_DETAILS.md` for architecture and script reference.

## Runtime layout and install finalization

Before installation, the project directory is the factory source checkout plus the
setup inputs created below. On the first `./install.sh` run, **all factory files and
inputs are moved into the hidden `.factory/` directory**, the factory clone's `.git/`
is removed, and the project root becomes a regular non-git project folder. After
installation the project root contains only the manager `AGENTS.md` (created in
Step 10) and the hidden `.factory/` factory home. Product/project files should be
created in the project root after installation — never inside `.factory/`.

## Interaction contract (read first)

- **Every step is a conversation.** For each step's **Discuss with the user** bullets:
  ask clear questions (you may propose options and a recommendation), then **stop
  and wait** for the user's reply.
- **Never treat template/example values as answers.** Do not copy
  `anthropic`, example member names/models, template roles, example stages, or
  placeholder text into the user's project without asking.
- **Summarize decisions back** after each discussion and get explicit confirmation
  before writing files or moving to the next step.
- **Ask before state-changing commands.** Before running `./install.sh` (and before
  any destructive or paid action), present a concise summary of the agreed setup and
  ask for explicit approval.
- **No silent assumptions.** If the user has not answered something required, stay
  blocked and ask again; do not choose on their behalf.
- **Manager owns external work communication.** The manager is solely responsible for
  external communication such as Jira, GitHub issues/trackers, chat, email, and
  stakeholder/user updates. Team members are isolated task workers, not chat contacts:
  they work only according to `how_to_work_with_tasks.md` and post their work results
  inside their containers (SQLite/API). Do not configure members as chat/Jira endpoints
  or ask them to update external channels.
- **Secrets:** never print, echo, log, or paste `PROVIDER_API_KEY`,
  `MEMBER_API_TOKEN`, `UI_PASS`, or git private keys. Do not ask the user to
  paste API keys into chat — ask them to fill `.env` themselves (or confirm it is
  filled). If asked to generate `MEMBER_API_TOKEN` or `UI_PASS`, write it without
  displaying it in output.
- **Never commit `.env`** (it is gitignored during setup).
- **Do not run `.factory/delete.sh`** (or `./delete.sh` before install) during
  installation. It permanently deletes managed containers and all factory runtime
  data. Only run it on explicit user request.
- **Keep the project directory (with `.factory/` and `AGENTS.md`) as the persistent
  runtime.** The first `./install.sh` relocates factory files/inputs into `.factory/`
  and removes the factory clone's `.git`; after install `.factory/` holds the factory
  source/docs/config/state and the project root holds only `AGENTS.md` + `.factory/`.
  Do not delete or move the project directory or `.factory/` after install.
- **Do not create product files in the project root before the first install** — they
  would be moved into `.factory/`. Create them in the project root after installation.
- One factory per Docker host: fixed container names (`factory-nginx`,
  `factory-ui`, `factory-<route>`), network `factory-net`, and port
  `127.0.0.1:9000`.
- Never touch unrelated Docker containers/networks/images or run `docker system prune`.
- Do not hand-edit generated `.factory/members-map.yaml` or
  `.factory/nginx/members.conf`; edit inputs under `.factory/` and re-run
  `.factory/install.sh` (or `./install.sh` on a fresh checkout before relocation).

## Required user decisions checklist

Before and during install, you must discuss and get answers for:

- persistent project directory (where the project and `.factory/` home live);
- AI **provider** and which models each member will use;
- how the API key, member token, and **UI login** (`UI_USER`/`UI_PASS`) go into
  `.env`;
- **project description** and main project rules (`PROJECT.md`);
- **team members**: their roles/responsibilities, route names, tools (Playwright,
  Git), and model per member;
- **human roles/responsibilities**: which decisions and manual steps stay with the
  user, plus **delivery flow** stages, ownership, gates, and transitions (`flow.yaml`);
- each member's instruction file content;
- task tracker and **external work communication** channels the manager will own
  (e.g. `gh`/GitHub Issues, Jira, chat, email); members are never chatted with
  directly;
- final approval before running `./install.sh` (or `.factory/install.sh` if already
  installed);
- permission before running any optional paid smoke task.

---

## Step 0 — Preflight

Run from the project root (the fresh clone root before first install, or the project
root with `.factory/` after install):

```bash
docker info
node --version     # must be >= 20
npm --version
docker ps -a --filter label=factory.managed=true
```

Check:

- Docker daemon is reachable and current user can use it.
- Network access works (first run needs `npm ci`, Docker base image/nginx pulls, and
  package installs inside the image build).
- Enough disk space for image builds and each member's
  `.factory/members/<route>/` data (Playwright members each download their own
  Chromium on first start).
- Port `127.0.0.1:9000` is free.
- If any managed factory containers already exist, **ask the user** whether this is
  an update/reinstall of the existing factory (rerunning `.factory/install.sh` on an
  existing install, or `./install.sh` from a fresh checkout, preserves data) or the
  wrong host. Do not run `.factory/delete.sh` without explicit instruction.
- If `.factory/install.sh` already exists, this project is already installed: use
  `.factory/install.sh` for later runs; do not copy a fresh factory repo into the
  project root over `.factory/`.

**Discuss with the user:** confirm this is the intended machine, the existing
factory state (if any), and that they want to continue on this host. Wait for their
confirmation before proceeding.

---

## Step 1 — Prepare the persistent project directory

**Discuss with the user first:**

- Ask where the persistent project directory should live (suggest a clear path such
  as `~/my-project`) and confirm they want the factory repo cloned/copied there.
- Explain that this directory is the project workspace: on the first `./install.sh`
  run, all factory files and setup inputs move into `.factory/` and the clone's `.git`
  is removed, leaving a regular non-git project folder with the manager's `AGENTS.md`
  and hidden `.factory/`.
- Before first install, put only factory repo files and the setup inputs created in
  Steps 2–7 here. Product/project files should be added to the project root after
  installation.

Then clone/copy the factory repo into the chosen directory and `cd` into it. All
remaining setup commands run there unless noted. Confirm the final path with the user.

---

## Step 2 — Choose the AI provider and create `.env`

**Discuss with the user first — do not pick a provider or model for them:**

- Which **provider** will be used (Pi provider id, e.g. `anthropic`, `openai`,
  `deepseek`, etc.)? Confirm it matches the API key the user has.
- Which **model ids** are valid/desired for this provider (you will ask per member
  in Step 4, but confirm the provider/model naming now).
- Ask the user to put the provider API key into `.env` themselves (or confirm it is
  already filled). Never ask them to paste the key into chat.
- Ask whether they want to supply `MEMBER_API_TOKEN` or have you generate a strong
  random token into `.env` without printing it.
- Ask which **UI login** (`UI_USER` and `UI_PASS`) the user wants for viewing the local
  dashboard at `/ui/`; they may supply values or you may generate a strong password
  without printing it. Never print `UI_PASS`.

Then:

```bash
cp .env.example .env
chmod 600 .env
```

These setup steps create `.env` at the project root before installation; after install
it moves to `.factory/.env`.

`.env` has exactly four required keys:

- `PROVIDER_API_KEY` — shared AI provider API key passed to every member as
  `PROVIDER_API_KEY`; only one provider/key is supported.
- `MEMBER_API_TOKEN` — shared bearer token for member `/api/v1/*` calls through
  nginx (`Authorization: Bearer <MEMBER_API_TOKEN>`).
- `UI_USER` — HTTP Basic auth username required to open the local UI at `/ui/`.
- `UI_PASS` — HTTP Basic auth password required to open the local UI at `/ui/`.
  Callers/browsers send it as HTTP Basic `Authorization`; never print it.

Never echo or print these values; never commit `.env`. Confirm with the user that
`.env` is filled and the provider choice is final before moving on.

---

## Step 3 — Discuss and create the project description (`PROJECT.md`)

**Discuss with the user first:** interview them about the project — do not invent
content or copy template examples. Ask about:

- project name, purpose/product overview, users/customers;
- goals, scope, non-goals;
- architecture/tech stack, repository/workspace layout;
- coding conventions, quality/testing rules;
- security/privacy/operational constraints;
- definition of done/reporting expectations;
- important references/links.

Then create `PROJECT.md` at the project root from `templates/PROJECT.md` (it moves
to `.factory/PROJECT.md` after installation):

```bash
cp templates/PROJECT.md PROJECT.md
```

Fill every section from the user's answers; present the draft for review and update
it until the user confirms it. Rules:

- Remove all template comments/instructions/placeholders (e.g. `[CUSTOMIZE: ...]`);
  file must be non-empty.
- **Never put secrets** in `PROJECT.md` (no API keys, tokens, passwords, private
  keys, `.env` values).
- Keep member-specific duties in member instruction files (Step 6), and workflow
  stages/ownership in `flow.yaml` (Step 5); do not duplicate them here.
- Do not commit a runtime `PROJECT.md` into the factory template repo; the template
  stays at `templates/PROJECT.md`.

Confirm with the user that `PROJECT.md` accurately reflects the project before
continuing.

---

## Step 4 — Plan the team members and human roles with the user

**Discuss with the user first — this is their team design, not a default:**

- What **member roles** do they need (e.g. analyst, architect, developer, reviewer,
  QA, release — only if the user confirms these or their own roles)?
- For each member:
  - **Route name** (key in `global_config.yaml`): must match
    `^[a-z0-9][a-z0-9-]*$`; `nginx` is reserved.
  - **Purpose/responsibilities** and how it fits the flow.
  - **Model** to use (valid model id for the chosen provider).
  - **Tools**: Playwright on/off; Git access on/off, plus `git_repo` and key source
    (raw/base64 `git_ssh_key` or `git_ssh_key_file`) if needed.
- Which **roles/steps stay with the human user(s)** (decisions, approvals, manual
  setup, credentials, external actions) — these become human-owned flow steps in
  Step 5. Ask about human roles/owners, not only AI members.
- Resource/rate-limit impact of the number of members (each runs its own container
  and agent; each Playwright member adds a browser and Chromium download). Keep the
  roster to what the user actually needs.
- Clarify the boundary: team members are task workers in isolated containers, not
  chat contacts. They work only according to `how_to_work_with_tasks.md` and post
  results inside their containers; all external work communication (Jira, trackers,
  chat, email, user updates) is handled by the manager.

Present the proposed roster + human responsibilities and ask the user to confirm or
adjust. Do not create files until they approve.

---

## Step 5 — Discuss and design the delivery flow (`flow.yaml`)

**Discuss with the user first — the workflow must come from them:**

Ask for the idea → production **delivery flow**: stages, their order, which stages
are handled by a **human** vs a **member** container, outputs/deliverables, acceptance
criteria, approval gates, loop-backs/failure paths, and which member route owns each
member step. Mark ownership up front:

- `owner: member` — performed by a team-member container; requires
  `member: <route>` from the approved roster;
- `owner: human` — performed by the user (decision, manual action, review, external
  setup); **must not have a `member` field** and must never be delegated;
- `gate: human` is a separate optional approval checkpoint after a stage, not
  ownership.

Copy `templates/flow.yaml` → `flow.yaml` at the project root and customize it with
the user's agreed flow (after installation it moves to `.factory/flow.yaml`):

- replace/remove example stages; keep stage `id` values unique;
- every stage must declare a valid `owner`;
- `owner: member` stages require a valid member route from Step 4;
- `owner: human` stages must omit `member`;
- fill `goal`, `instructions`, `inputs`, `outputs`, `acceptance`, `gate`, `next`
  (including any `{when, to}` branches), and `on_failure`;
- remove example/template comments that do not apply.

Present the resulting flow outline to the user, ask for edits, and wait for explicit
approval before continuing.

---

## Step 6 — Create instruction files for each member

**Discuss with the user first:** for each approved member, draft its role
instructions and review them with the user before writing. Include:

- who the member is, its responsibilities and boundaries;
- what "done" means, expected outputs/artifacts;
- any project/tool/process constraints and collaboration expectations.

Create each file at the path chosen in Step 7 (e.g. `roles/<route>.md`, relative to
the project root before install and to `.factory/` after install — the same relative
path is preserved when the file moves into `.factory/`). These files are mounted into
containers and used as each member's `AGENTS.md`. Paths resolve relative to the
factory home (project root before install, `.factory/` after); missing files cause
install to fail. Do not put secrets in instruction files. Confirm the final draft
with the user for each member (or the whole set) before proceeding.

---

## Step 7 — Create `global_config.yaml` from the approved plan

**Discuss with the user first:** summarize the provider, members, models,
instruction files, Playwright/Git settings, and confirm they match what was agreed.

Then create `global_config.yaml` at the project root before install (it moves to
`.factory/global_config.yaml` after install):

```bash
cp global_config.example.yaml global_config.yaml
```

Edit it:

- Top level: `provider: <provider id>` (required, global for every member).
- `members`: map keyed by **route name** (required, at least one). Each member:
  - `model`: required model id;
  - `instruction_file`: required path relative to the factory home (project root
    before install, `.factory/` after; must exist);
  - `playwright`: optional bool, default `false`;
  - optional git fields: `git_access` (bool, default `false`), `git_repo`,
    `git_ssh_key` (raw/base64 PEM content), `git_ssh_key_file` (path relative to the
    factory home, or absolute; must exist).
- Unknown/extra keys are rejected so typos fail fast. Do not put `PROVIDER_API_KEY`
  or `MEMBER_API_TOKEN` in this file.

Re-check that every `instruction_file`/`git_ssh_key_file` exists; confirm with the
user that the config matches the approved roster before installing.

---

## Step 8 — Get final approval, then run `./install.sh`

**Discuss with the user and get explicit approval before running anything.** Present
a concise summary of the agreed setup:

- project directory path;
- provider and per-member model/route/tool plan;
- `PROJECT.md` summary;
- flow stage list with human-owned vs member-owned stages;
- instruction files;
- `.env` ready (never show values).

Ask the user to confirm and explicitly authorize the install. Only then run:

```bash
./install.sh
```

On the first run from a fresh checkout, `install.sh` first moves all factory files and
setup inputs into `.factory/`, removes the factory clone's `.git/`, and re-executes
itself as `.factory/install.sh`. After that, the project root contains only the hidden
`.factory/` home (plus `AGENTS.md` once Step 10 creates it) and is a regular non-git
project folder. Use `.factory/install.sh` for all later reruns from the project root.

Run with a generous timeout: first run installs host-side installer deps (`npm ci`),
builds `team-member:local` from `.factory/docker/team-member` and
`factory-ui:local` from `.factory/ui/`, pulls nginx/base image layers, creates
`.factory/members/<route>/{workspace,data}`, the `factory-net` network, member
containers, the read-only UI snapshot `.factory/ui-data/` (including the approved
`.factory/flow.yaml` and `.factory/PROJECT.md`), `factory-ui`, and `factory-nginx`,
then waits for health. Members with `playwright: true` may download Chromium at
startup; first install can take several minutes. Do not kill it prematurely.

Notes:

- UI snapshot/redeploy rule: `factory-ui` reads `.factory/ui-data/` (sanitized flow,
  install-time factory `PROJECT.md`, member metadata/settings) at startup only.
  Changes to `.factory/flow.yaml`, `.factory/PROJECT.md`,
  `.factory/global_config.yaml`, or role instruction files under `.factory/` are
  **not** live in the UI snapshot (Flow/config); rerun `.factory/install.sh` after
  changes to regenerate the snapshot and recreate `factory-ui` when changed. An
  unchanged rerun keeps the existing `factory-ui` container. Member statuses poll live
  every 60 seconds, and the Members page loads each member's three documents live from
  that container through the UI backend; pressing **Refresh** reloads open document
  viewers (per-member document API edits need no redeploy).
- `factory-ui` has no host port, mounts only `.factory/ui-data:/ui-data:ro`, receives
  `MEMBER_API_TOKEN` and `LESSON_REVIEW_KEY` as backend-only env, and uses `GATEWAY_URL=http://factory-nginx`.
  Never put secrets in UI inputs; responses and built assets must not contain tokens
  or keys.
- The installer generates `.factory/members/.lesson-review-key` outside the member
  mounts. Preserve it across restarts. No new `.env` entry is needed. Anyone with
  the dashboard login can approve or reject lesson candidates.
- On success it exits `0` and prints the summary (gateway URL/routes/map path).
- On failure: if the failure happens after relocation, inputs now live under
  `.factory/` (`.factory/.env`, `.factory/global_config.yaml`, `.factory/PROJECT.md`,
  `.factory/flow.yaml`, instruction files under `.factory/`); read the printed
  error/logs, fix them there, and **tell the user what failed and what you propose to
  change**; get approval before re-running if the change affects project decisions.
  Re-running `.factory/install.sh` is idempotent:
  unchanged containers are kept; changed config/image/instruction/`PROJECT.md`
  content recreates affected members (all members when `PROJECT.md` changes),
  workspace and `/data` persist. Do not run `.factory/delete.sh` to "fix" an error.
- Installer validation runs before Docker changes; missing/invalid inputs (including
  missing/empty/whitespace-only `PROJECT.md`) fail fast.

---

## Step 9 — Verify installation and review with the user

`install.sh` already checks member health/authenticated status through nginx and UI
reachability at `GET /` and `GET /api/ui/config`. Still verify the actual payloads:

- Base URL: `http://127.0.0.1:9000`
- UI: open `http://127.0.0.1:9000/ui/` (`http://127.0.0.1:9000/` redirects there;
  the browser will prompt for HTTP Basic auth using `UI_USER` / `UI_PASS` from
  `.factory/.env`) — Flow page (stage outline, stage/member settings without
  secrets, provider, rendered `PROJECT.md`, human vs member ownership) and Members
  page (`/ui/members` — health/busy/current task/queue/flags and each member's own
  live `AGENTS.md`, `PROJECT.md`, and `how_to_work_with_tasks.md`; press Refresh to
  reload open viewers). Without login the UI returns 401.
- Open `/ui/lessons` to check that the review queue loads. A fresh factory starts
  with no candidates. Review decisions change persistent member state, so leave
  real candidates to the user.
- Health (no auth): `GET /v1/<route>/health` → `200 {"ok":true}`
- Status (auth required): `GET /v1/<route>/status` with header
  `Authorization: Bearer <MEMBER_API_TOKEN>` (read from `.factory/.env`; do not
  print it).

For each member confirm in the status JSON:

- `model_ready: true`; provider/model match the configuration;
- `playwright_enabled` matches config, and when enabled `playwright_ready: true`
  (if false, inspect `docker logs --tail 100 factory-<route>` and restart the
  container to retry startup, then re-check);
- `git_access` matches config.

Also confirm project description and task-guide wiring:

- host `.factory/PROJECT.md` and `.factory/how_to_work_with_tasks.md` are mounted
  read-only into each member as seed files at `/seed/PROJECT.md` and
  `/seed/how_to_work_with_tasks.md` (env `PROJECT_SEED_FILE=/seed/PROJECT.md`,
  `TASKS_GUIDE_SEED_FILE=/seed/how_to_work_with_tasks.md`); the member entrypoint
  copies them only when missing into persistent per-container
  `/data/docs/project.md` and `/data/docs/how_to_work_with_tasks.md`;
- `/var/project.md` and `/var/how_to_work_with_tasks.md` are symlinks to those
  per-container copies; env `PROJECT_FILE=/var/project.md` and
  `TASKS_GUIDE_FILE=/var/how_to_work_with_tasks.md` stay unchanged;
- every member's `/data/pi-agent/AGENTS.md` is seeded from the role instruction file
  only when missing, preserved across restarts, and always contains its role
  instructions followed by a blank line, `Please read how to work with tasks here:
  /var/how_to_work_with_tasks.md`, a blank line, and the final line
  `Project details are available in /var/project.md` (trailing newline, no duplicate
  pointer lines); neither referenced file's content is embedded in `AGENTS.md`;
- the per-member document API through nginx (`GET|PUT /v1/<route>/files/agents-md`,
  `.../project-md`, `.../tasks-guide`, authenticated with
  `Authorization: Bearer <MEMBER_API_TOKEN>`) updates only that member's persistent
  copies. Host `.factory/PROJECT.md`, `.factory/how_to_work_with_tasks.md`, role
  files, and other members remain unchanged. Edits survive `docker restart` and
  install reruns that keep `/data`; `.factory/delete.sh` removes member data so a
  fresh install reseeds. `PUT .../agents-md` applies to the next task automatically
  without `/session/reset` or container restart (each task runs in a fresh Pi session).

If anything is wrong: inspect logs (never print secrets), explain the issue to the
user, agree on the fix, rerun `.factory/install.sh` (and restart if needed), and
re-verify.

**Optional end-to-end check:** ask the user first (it uses provider tokens) before
submitting one tiny task to one member — e.g. `POST /v1/<route>/tasks` with
`{"message":"Reply with exactly OK. Do not modify files."}`, poll
`GET /v1/<route>/tasks/<task_id>/wait?timeout=30` until terminal, and check the
result/final text. This confirms provider key + model end-to-end. Only do it with
permission.

Report verification results to the user and get confirmation that installation looks
correct before moving to manager setup.

---

## Step 10 — Discuss task tracking/external communication and create manager `AGENTS.md`

The manager is a Pi session started from the **project root**; Pi auto-loads
`AGENTS.md` there, reads `.factory/PROJECT.md` as canonical project
description/rules, reads `.factory/how_to_work_with_tasks.md` for the shared
task/result contract, and follows `.factory/flow.yaml` as the project workflow. The
manager is the sole owner of external work communication; team members work only
per `.factory/how_to_work_with_tasks.md`, post results inside their containers, and
are not chatted with directly.

**Discuss with the user first — ask which task tracker and external communication
channels the manager should own and how:** e.g. GitHub Issues via `gh` (repo, labels,
optional project board), Jira project/board, chat channels, email, or user status
updates. Ask for the exact repositories/labels/boards/channels or instructions; do
not assume or invent them. If they do not want tracking yet, record that and say the
manager must ask before tracking or posting externally.

Copy `.factory/templates/manager-AGENTS.md` → `AGENTS.md` in the project root and
fill every `CUSTOMIZE` section from the user-approved plan; review the draft with the
user before finalizing:

- project name and manager-specific notes; keep `.factory/PROJECT.md` as canonical
  project rules and do not duplicate its contents in `AGENTS.md` (the manager reads
  `.factory/PROJECT.md` at runtime);
- member roster table (route, role/use-for, instruction file) from
  `.factory/members-map.yaml` and the Step 6 instruction files (paths relative to
  `.factory/`);
- workflow/flow reference (the manager reads `.factory/flow.yaml` at runtime);
- external work communication ownership: fill the External work communication section
  with the user's Jira/GitHub/chat/email/user-update setup; state that team members
  are task workers in isolated containers, are not chatted with directly, follow only
  `.factory/how_to_work_with_tasks.md` (+ `.factory/PROJECT.md` + role instructions),
  and post results inside their containers (SQLite/API) which the manager
  reads/verifies and translates into external communication;
- task tracking details from the user's choice above, with rules for
  creating/updating/closing task items; if none is configured, instruct the manager
  to ask the user before tracking;
- Remove the template header comment and every `CUSTOMIZE` marker/placeholder; keep
  the stable runtime/REST/safety sections. Do not put secrets in `AGENTS.md` or
  `.factory/flow.yaml`. Ensure the **very last line** of `AGENTS.md` is exactly
  `Project details are available in .factory/PROJECT.md` with no content after it,
  and that the line
  `Please read how to work with tasks here: .factory/how_to_work_with_tasks.md`
  appears before it.

Validate before handoff:

- no `CUSTOMIZE`/`[CUSTOMIZE` placeholders remain in `AGENTS.md` or
  `.factory/PROJECT.md`;
- `.factory/PROJECT.md` and `.factory/how_to_work_with_tasks.md` exist
  (`PROJECT.md` non-empty);
- `AGENTS.md` contains the line
  `Please read how to work with tasks here: .factory/how_to_work_with_tasks.md` and
  ends with the exact final line
  `Project details are available in .factory/PROJECT.md` (no trailing content after
  it);
- every stage in `.factory/flow.yaml` has a valid `owner`; every `owner: member` route
  exists in `.factory/members-map.yaml`; no `owner: human` stage has a `member`;
- `AGENTS.md` is at the project root; `.factory/PROJECT.md`, `.factory/flow.yaml`,
  `.factory/members-map.yaml`, and `.factory/how_to_work_with_tasks.md` are under
  `.factory/`.

If you changed `.factory/flow.yaml` after install, rerun `.factory/install.sh` so the
UI snapshot updates (and mention this to the user). Ask the user to review/finalize
`AGENTS.md` with you.

---

## Step 11 — Handoff and emergency stop

- **Keep the project directory** containing `AGENTS.md` and the hidden `.factory/`
  factory home (`members/`, `nginx/`, `ui-data/`, `members-map.yaml`, source,
  config, docs, instruction files). After install it is a regular non-git folder
  (the factory clone `.git` was removed); do not delete or move it.
- With the user's confirmation, copy `.factory/stop.sh` somewhere convenient for
  emergency stops, e.g.:

  ```bash
  cp .factory/stop.sh ~/factory-stop.sh
  chmod +x ~/factory-stop.sh
  ```

  `.factory/stop.sh` works from anywhere (it finds containers by Docker labels) and
  stops nginx first, then `factory-ui` and all members gracefully, preserving all
  data, containers, and `.factory/ui-data`. It is not a delete. Re-running
  `.factory/install.sh` from the project root starts existing containers again and
  preserves workspace/data.

- Present the final handoff to the user (without printing secrets):
  - installation succeeded; gateway base URL `http://127.0.0.1:9000` and dashboard
    at `http://127.0.0.1:9000/ui/` (`/` redirects there; browser Basic auth uses
    `UI_USER`/`UI_PASS` from `.factory/.env`, never print the password);
  - generated `.factory/members-map.yaml` path and configured route names;
  - manager `AGENTS.md` at the project root; `.factory/flow.yaml`,
    `.factory/PROJECT.md` (canonical host project rules; seeded into each member's
    persistent per-container copy at `/var/project.md` and editable per container via
    the member document API without changing the host file), and
    `.factory/how_to_work_with_tasks.md`; and the configured task
    tracker/external communication setup;
  - the project root is a regular non-git folder containing `AGENTS.md` + `.factory/`;
    create product files in the project root, not inside `.factory/`;
  - the manager is responsible for external work communication (Jira/chat/tracker/etc.);
    team members work only per `.factory/how_to_work_with_tasks.md` and report results
    inside their containers — they are not designed for direct chat;
  - start the manager Pi session from the **project root** so `AGENTS.md` loads;
  - authenticated calls require `Authorization: Bearer <MEMBER_API_TOKEN>` from
    `.factory/.env`;
  - project directory and `.factory/` factory home paths, and emergency stop path;
  - how to update: edit files under `.factory/` (`global_config.yaml`, instructions,
    `PROJECT.md`, `flow.yaml`, `.env`) and rerun `.factory/install.sh` from the project
    root (data preserved; UI snapshot/container refreshes only on rerun). For
    per-member document edits use the member document API (see manager `AGENTS.md`);
    those persist in member `/data` and are not overwritten by install reruns;
  - `.factory/delete.sh` fully wipes managed containers (including `factory-ui`) and
    factory runtime state under `.factory/` (`members/`, `nginx/`, `ui-data/`,
    `members-map.yaml`) — do not run unless the user explicitly asks; it preserves
    factory source/config/inputs under `.factory/`, `AGENTS.md`, and images such as
    `factory-ui:local`.
