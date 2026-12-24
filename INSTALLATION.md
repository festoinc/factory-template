# First Installation — Instructions for the AI Agent

## Changing a running team

If the factory already has `.factory/team.sh`, start here. Run commands on the
factory host from the project root. For example, to replace `security` with
`qa-architect` in one change, follow these steps.

1. Write `.factory/roles/qa-architect.md`. In `.factory/global_config.yaml`,
   remove the `security` entry and add `qa-architect` with its model,
   `instruction_file: roles/qa-architect.md` and any required tools.
2. Update `.factory/flow.yaml`. Remove `security-check`, insert `e2e-review`
   after `red-tests` and update all transitions. Preserve any human gates.
3. Run `.factory/team.sh plan`. Check for `create` on `qa-architect`, `retire`
   on `security`, and `keep` on the other routes. Resolve any blockers.
4. Run `.factory/team.sh apply`, then repeat `.factory/team.sh plan` to verify
   there are no remaining changes. Check the published roster and workflow in the UI.

The new route gets a separate identity. The retired route retains its data.
To change only a member's responsibilities, keep its route, edit its role file
and use the same commands. The effective instructions are available through
`GET /v1/<route>/files/agents-md`. If the live instructions and source file
conflict, pass `--role-source qa=live` to preserve the API edit, or
`--role-source qa=file` to apply the host copy. Use the same choice for plan
and apply. Never delete member data to update a role.

The factory regenerates `members-map.yaml` on publication. A manager on a
different host uses `.factory/manager.sh export --base-url https://<public-host>
--output <bundle>` to receive a verified committed generation (read-only
manifest, manager-facing roster, workflow, project/task instructions, manager
template and API reference). Keep the manager's customized `AGENTS.md` outside
the refreshable bundle directory, supply `MEMBER_API_TOKEN` separately, and
refresh after each successful change. Export publishes atomically (verified
prior bundles are exchanged without a missing-output window) and the manager
checks every exported file against `manifest.json` hashes, compares its
generation with the authenticated `GET /api/manager/generation` endpoint
(`503` during apply cutover/recovery means wait and retry), and stops stale
delegation until refreshed. See [MANAGER.md](MANAGER.md),
[OPERATOR.md](OPERATOR.md) and [API.md](API.md). Editing the factory's generated
map triggers drift detection.

See [Step 8b](#step-8b--routine-changes-after-installation-teamsh) for restoration,
recovery and upgrade behavior.

## First installation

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
  `127.0.0.1:9000`. Members with `docker_access: isolated` also get a companion
  named `factory-docker_<route>` and a dedicated route network; the companion is
  the only privileged factory container.
- Never touch unrelated Docker containers/networks/images or run `docker system prune`.
- Do not hand-edit generated `.factory/members-map.yaml`, an immutable `.factory/workflows/generation-<N>.yaml`,
  `.factory/nginx/conf.d/members.conf` or `.factory/ui-data/`. For routine changes after
  installation (add/retire a member, edit role files, update `flow.yaml`), edit inputs
  under `.factory/` and use `.factory/team.sh plan` then `.factory/team.sh apply`.
  Shared changes (provider, credentials, review key, shared `PROJECT.md`/task-guide
  seeds, shared runtime/UI image) require an explicit `.factory/install.sh` run.

## Required user decisions checklist

Before and during install, you must discuss and get answers for:

- persistent project directory (where the project and `.factory/` home live);
- AI **provider** and which models each member will use;
- how the API key, member token, and **UI login** (`UI_USER`/`UI_PASS`) go into
  `.env`;
- **project description** and main project rules (`PROJECT.md`);
- **team members**: their roles/responsibilities, route names, tools (Playwright,
  Git, optional dedicated Docker engine), and model per member;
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
  Chromium on first start; members with `docker_access: isolated` keep a separate
  Docker engine data directory under `members/<route>/docker-engine/`).
- Optional `resources`/`docker_resources` limits are enforced by Docker on the
  member container and its dedicated engine companion; plan them against the host's
  available CPUs/memory.
- If any member will use `docker_access: isolated`, the host must allow a
  privileged Docker-in-Docker companion container (`docker:27.5.1-dind`) and its
  kernel/cgroup requirements. This mode is for trusted local projects only; see
  the host risk note in Step 7.
- Port `127.0.0.1:9000` is free.
- If any managed factory containers already exist, **ask the user** whether this is
  an update/reinstall of the existing factory (rerunning `.factory/install.sh` on an
  existing install, or `./install.sh` from a fresh checkout, preserves data) or the
  wrong host. Do not run `.factory/delete.sh` without explicit instruction.
- If `.factory/install.sh` already exists, this project is already installed:
  routine team changes use `.factory/team.sh plan`/`apply`; `.factory/install.sh` is
  for first install, repair/migration and shared changes. Do not copy a fresh factory
  repo into the project root over `.factory/`.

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
  - **Tools**: Playwright on/off (Playwright is installed on demand at container
    startup; disabled members stay on the lightweight runtime); Git access on/off,
    plus `git_repo` and key source (raw/base64 `git_ssh_key` or `git_ssh_key_file`)
    if needed; **Docker access** (`disabled` by default or `isolated` for a trusted
    QA member that needs its own Docker engine; explain the privileged companion
    risk below before selecting it); **image profile** (`default` slim Node 24
    image, `debian-full` with Debian's broader userspace and toolchain, or `custom`
    with an administrator Dockerfile) if the member needs more than the default.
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
  - `image`: optional profile, `default` (omitted is the same as `default`),
    `debian-full`, or `custom`. `default` uses `node:24-bookworm-slim` and builds
    local tag `team-member:local`; `debian-full` uses `node:24-bookworm` and builds
    `team-member:debian-full`. A mixed team builds each distinct profile once.
    Both built-in profiles include Node 24, Pi, the entrypoint and health check;
    Chromium system dependencies are installed at runtime only when Playwright is
    enabled (including when a preserved browser cache is reused after a profile
    change), so Playwright-disabled members remain lightweight. Unknown values fail
    validation before Docker changes;
  - `dockerfile`: required only when `image: custom`, rejected otherwise. It must be
    a relative path to a regular file inside a dedicated build-context subdirectory
    under the factory home's `images/`, for example `images/qa/Dockerfile` with
    context `images/qa/`. Absolute paths, `..` traversal, missing/nonregular files
    and symlink escapes are rejected; the project root, secrets and member state
    stay outside the context. The recipe may extend `team-member:local` or
    `team-member:debian-full` (for example `FROM team-member:debian-full`); the
    installer builds required local parents first, builds each distinct recipe and
    context once under a stable collision-resistant local tag, and uses the
    resulting image ID so changed copied inputs apply on reinstall. Before
    replacing any member it checks the custom image for the actual factory
    ENTRYPOINT executable (`/usr/local/bin/docker-entrypoint.sh` as the first
    entrypoint element), health check, root-compatible user, Node 24, Pi and required
    `/app` runtime files using inspect metadata and a probe with no credentials, host
    mounts or network. A failed build or preflight leaves running members in place;
  - `docker_access`: optional, `disabled` (default/omitted) or `isolated`. These
    are the only accepted values; anything else, including future `vm`, fails
    validation with the member path before Docker changes. `isolated` starts one
    versioned Docker-in-Docker companion (`docker:27.5.1-dind`) per enabled route,
    with a collision-safe container name, dedicated factory labels, separate engine
    data and a per-route Unix socket shared only with that member. Images used by
    `docker_access: isolated` members are built with a separate Docker client layer
    (`INSTALL_DOCKER=1`) providing Docker CLI, Buildx and Compose; images used only
    by ordinary members skip those downloads and architecture checks. The member
    gets explicit `DOCKER_HOST=unix:///run/factory-docker/docker.sock`, and no host
    Docker socket or privileged mode. Before replacing members the installer runs a
    no-credentials, no-network probe checking `docker --version`, `docker buildx
    version` and `docker compose version` in every enabled image. The companion has
    no TCP listener, no host port, no
    `factory-net` access and no member data/role/key/seed mounts; it shares only
    the same member workspace at `/workspace` for Compose bind mounts. The member
    stays on `factory-net` and both join a dedicated route network where the
    companion is reachable as `docker` (a project publishing port 3000 inside the
    private engine is reachable at `http://docker:3000` from that member).
  - `resources`: optional mapping with positive `cpus` and/or `memory` limits
    independently for the member container (for example `cpus: 2`, `memory: 4g`).
    `docker_resources`: optional mapping with positive `cpus` and/or `memory`
    limits for the dedicated engine companion; it is rejected on members without
    `docker_access: isolated`. Unknown fields, non-positive values and malformed
    memory sizes fail validation with the member path. Both sets map to Docker
    `--cpus`/`--memory` flags and participate in container/engine spec hashes so a
    limit change replaces the affected runtime.
  - `playwright`: optional bool, default `false`;
  - optional git fields: `git_access` (bool, default `false`), `git_repo`,
    `git_ssh_key` (raw/base64 PEM content), `git_ssh_key_file` (path relative to the
    factory home, or absolute; must exist).
- Unknown/extra keys are rejected so typos fail fast. Do not put `PROVIDER_API_KEY`
  or `MEMBER_API_TOKEN` in this file.

Custom image example (`images/qa/Dockerfile` is included as a working example):

```yaml
members:
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/qa/Dockerfile
```

```dockerfile
FROM team-member:debian-full
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*
```

Dedicated Docker engine example (trusted local QA only):

```yaml
members:
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
    resources:
      cpus: 2
      memory: 4g
    docker_resources:
      cpus: 4
      memory: 8g
    playwright: true
```

**Docker access host risk (read before enabling):** the `docker_access: isolated`
companion is the only factory container that runs with privileged mode. It runs a
dedicated Docker daemon on your host kernel. A dedicated daemon separates project
resources and sockets between routes, but it **cannot safely contain hostile
workloads** or replace a VM boundary; enable it only for trusted local projects on a
trusted host, and never run untrusted Compose files, images or build recipes through
it. The host risk is accepted explicitly by the administrator; ordinary members
without `docker_access: isolated` never start a companion or receive a Docker socket.

For Compose projects, keep bind mounts under `/workspace` (the same host member
workspace is mounted at `/workspace` in both containers). Do not put member secrets
in Compose interpolation or build arguments; commit or generate project-specific
environment files/variables inside the member workspace and reference them from the
project instead. Task shell commands inherit `DOCKER_HOST` and a unique
`COMPOSE_PROJECT_NAME` per task, but provider/API/Git-key/review credentials are
removed from that shell environment while the member server keeps its own credentials
and Git configuration. After success, failure, cancellation, shutdown or crash
recovery, the worker verifies the route-specific daemon identity on the expected Unix
socket and removes all task containers, temporary volumes and networks inside that
dedicated engine, including standalone containers and overridden Compose project
names. It preserves `/workspace`, `/data`, images and build cache and never runs
host-wide prune commands. Failure diagnostics are bounded and redacted before
removal; cleanup failure is surfaced in logs and task errors rather than reported as
success.

**Custom image trust:** the administrator controls the Dockerfile recipe and every
file copied from the `images/<name>/` build context. A custom image receives member
credentials at runtime (provider key, member API token, review digest and any
configured Git key), so only build trusted recipes and review changes to the context.
Compatibility preflight only checks the runtime contract; it cannot establish whether
an image is trustworthy. Standard profiles work without any `images/` directory.

Re-check that every `instruction_file`/`git_ssh_key_file` exists; confirm with the
user that the config matches the approved roster before installing.

---

## Step 8 — Get final approval, then run `./install.sh`

**Discuss with the user and get explicit approval before running anything.** Present
a concise summary of the agreed setup:

- project directory path;
- provider and per-member model/route/tool plan, including whether any member uses
  `docker_access: isolated` and that its companion will be privileged;
- `PROJECT.md` summary;
- flow stage list with human-owned vs member-owned stages;
- instruction files;
- `.env` ready (never show values).

Ask the user to confirm and explicitly authorize the install. Only then run:

```bash
./install.sh
```

On the first run from a fresh checkout, `install.sh` checks dependencies,
validates inputs and checks for Docker resource conflicts before moving files.
It then moves all factory files and setup inputs into `.factory/`, removes the factory clone's `.git/`, and re-executes
itself as `.factory/install.sh`. After that, the project root contains only the hidden
`.factory/` home (plus `AGENTS.md` once Step 10 creates it) and is a regular non-git
project folder. Use `.factory/team.sh plan` / `apply` for routine team changes and
`.factory/install.sh` for repair, migration and shared changes from the project root.

### Slow startup or an interrupted first install

Playwright members install browser dependencies and download Chromium on first
start. A running member can temporarily report `unhealthy` during that work.
The installer waits for health within the configured deadline. A stopped
or missing member fails the startup check. No browser cache is required.

Both install and live apply use `FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS`
in milliseconds. The default is 300000 (five minutes). For a slow connection,
allow ten minutes with the command that matches the current operation.

| Operation | Command from the project root |
| --- | --- |
| First run before relocation | `FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS=600000 ./install.sh` |
| Retry after relocation | `FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS=600000 .factory/install.sh` |
| Live change | `FACTORY_INSTALL_DOCKER_HEALTH_TIMEOUT_MS=600000 .factory/team.sh apply` |

`--drain-timeout` controls how long to wait for accepted work to finish.
It does not change the startup deadline. If startup fails, check the named
member's logs, for example `docker logs --tail 100 factory-qa`.

After relocation, keep the same inputs and run `.factory/install.sh --plan`
to check whether setup can resume. Retry with `.factory/install.sh`. The
installer checks ownership and reuses matching resources. It keeps a private
`runtime/bootstrap.json` until the first generation is committed. If an earlier
installer stopped at member health before creating the map, the updated installer
can also recognize matching labeled resources using the original installation ID
and review key. Do not invent a map, remove containers or delete member data.
If verification fails, investigate the reported mismatch before proceeding.

### What the installer builds

The first run installs host-side installer dependencies (`npm ci`),
builds each distinct member image profile from `.factory/docker/team-member`
(`team-member:local` for `default`, `team-member:debian-full` for `debian-full`);
profiles used by at least one `docker_access: isolated` member are built with
`INSTALL_DOCKER=1`, while profiles used only by ordinary members omit the Docker
client layer, builds required custom recipes from their `images/<name>/` contexts
(preparing any built-in parent first), and builds `factory-ui:local` from
`.factory/ui/`, pulls
nginx/base image layers and (when enabled) `docker:27.5.1-dind`, creates
`.factory/members/<route>/{workspace,data}` plus separate companion engine/socket
directories, the `factory-net` network, dedicated route networks and Docker
companions, member containers, the read-only UI snapshot
`.factory/ui-data/` (including the approved `.factory/flow.yaml` and
`.factory/PROJECT.md`), `factory-ui`, and `factory-nginx`, then waits for health.
Members with `playwright: true` may download Chromium and its system libraries at
startup; members with `playwright: false` skip that runtime install. Members with
`docker_access: isolated` have their image's Docker CLI/Buildx/Compose commands
preflighted, apply member/engine `--cpus`/`--memory` limits, and wait for their
companion engine's bounded readiness probe (both container inspect and inner exec
probes are bounded by the remaining deadline) before their own container starts. The
installer stops a member worker before stopping/replacing its engine and repairs a
missing route-network attachment on rerun. First install can take several minutes. Do
not kill it prematurely.

Notes:

- Members page environment summary and details: each member card shows its static
  **Image profile** (for example `Debian Full`), Docker capability/state
  (`Disabled` or `Isolated · Starting/Ready/Unavailable/Stale`), live running
  container count, total container count and **aggregate** workload memory/CPU across
  running containers in that member's dedicated Docker engine. Configured workload
  limits come from `docker_resources` in the snapshot and are shown only when
  specified (for example `3.2 GiB / 8 GiB`, `1.4 / 4 CPUs`); unknown usage is shown
  explicitly as `Unknown`, and the layout stacks compactly on small screens. **View
  containers** loads a read-only list on demand (name, short ID, state, status; no
  raw inspect data or environment variables), and **View logs** loads a bounded
  (default 100, maximum 500 lines and 64 KiB) redacted tail for a validated
  container ID on the selected member. Logs are untrusted text rendered escaped in
  a plain `<pre>` block with a warning that **project logs may contain sensitive
  application data**. Known factory secrets are redacted, but other application
  data in project logs may still be sensitive. A failed or timed-out Docker query
  stays confined to the Docker panel and leaves member health, tasks, documents and
  lessons usable. Image editing, workload controls and VM support remain outside
  this phase.
- UI snapshot/live-generation rule: `factory-ui` mounts `.factory/ui-data:/ui-data:ro`
  and reads the small `manifest.json` pointer to a complete, sanitized, versioned
  snapshot generation under `ui-data/generations/<generation>/`. The dashboard checks
  for a new manifest on requests/periodically, validates the manifest revision and
  files, then swaps the in-memory snapshot and status poller together (stopping old
  polls and keeping the previous pair on error). Routine `.factory/team.sh apply`
  publishes new generations for route/role/flow changes without rebuilding or
  recreating `factory-ui`; `.factory/install.sh` upgrades the UI image itself. Member
  statuses poll live every 60 seconds, and the Members page loads each member's three
  documents, training summary/history and (for `docker_access: isolated`) live
  environment status from that container through the UI backend; pressing **Refresh**
  reloads configuration, open document viewers, training status, open training
  history, lessons and open Docker details. Retired routes disappear from config,
  status polling, lesson and training routes, and document endpoints. Snapshot
  `PROJECT.md` (Flow page) still changes only when a new snapshot is published.
- `factory-ui` has no host port, mounts only `.factory/ui-data:/ui-data:ro`, receives
  `MEMBER_API_TOKEN`, `LESSON_REVIEW_KEY` and the separate `TRAINING_UI_KEY` as
  backend-only env, and uses `GATEWAY_URL=http://factory-nginx`.
  Never put secrets in UI inputs; responses and built assets must not contain tokens
  or keys.
- The installer generates `.factory/members/.lesson-review-key` outside the member
  mounts. Preserve it across restarts. No new `.env` entry is needed. Anyone with
  the dashboard login can approve or reject lesson candidates.
- The installer also generates two independent host-only training secrets outside
  member mounts: `.factory/members/.training-manager-key` (mode `0600`) and
  `.factory/members/.training-ui-key` (mode `0600`). Members receive only
  `TRAINING_MANAGER_HASH` and route-scoped `TRAINING_UI_HASH`; the manager receives
  `TRAINING_MANAGER_KEY` separately (never in the bundle, `AGENTS.md`, logs or
  arguments) and only `factory-ui` receives `TRAINING_UI_KEY`. Members receive only
  hashes/verification material; the UI backend derives the route-scoped
  `X-Training-UI-Key` server-side and proxies only the setting toggle and undo
  actions. The dashboard never exposes manager review submission or secrets. No new
  user-facing training setting is added to `.env` or `global_config.yaml`, and
  existing installations gain the keys without resetting saved training toggles or
  history. Rotating either key requires an explicit `.factory/install.sh` run.
- Each member card on the Members page has one **Training** switch and an expandable
  **Training history** section. Defaults are **On** for brand-new member databases
  and **Off** for pre-training databases migrated on upgrade. One switch affects only
  its member; turning it off stops future automatic role edits immediately while
  preserving published changes, history and human lesson decisions. Turning it back
  on applies only to new assignments and never revives old pending reviews. History
  loads lazily newest-first with **Load older reviews** / **Load all older**, and each
  review expands to show rationale, observation, acceptance, evidence, exact role
  diff, publication state, later checks and reversal history. **Undo** is available on
  applied changes even while Training is off: it previews the affected text, confirms
  that specific reversal, uses a current live revision, preserves unrelated edits and
  approved critical lessons, and reports conflicts without overwriting newer text.
  Pending reviews and interrupted/unapplied/conflicting publications display
  actionable guidance; restart/lifecycle recovery reconciles journaled publications
  and unresolved conflicts are surfaced for operator action. For an existing
  manager, follow the [prompt update instructions](OPERATOR.md#updating-an-existing-manager).
  Training remains independent of the Lessons
  page (`/ui/lessons`), where humans approve/reject each candidate and choose
  severity explicitly in both training modes.
- On success it exits `0` and prints the summary (gateway URL/routes/map path).
- On failure: if the failure happens after relocation, inputs now live under
  `.factory/` (`.factory/.env`, `.factory/global_config.yaml`, `.factory/PROJECT.md`,
  `.factory/flow.yaml`, instruction files under `.factory/`); read the printed
  error/logs and **tell the user what failed and what you propose to change**.
  For an interrupted first install, keep the original inputs and follow the
  [retry procedure](#slow-startup-or-an-interrupted-first-install).
  After a successful install, use `.factory/team.sh plan` and `apply` for role
  changes. Re-running `.factory/install.sh` keeps unchanged containers and
  recreates members affected by changes to runtime configuration, image profile,
  custom recipe or build context. Workspaces, `/data`, roles and lessons
  persist. Changing one member's image
  or custom recipe does not disturb other members, including members sharing an
  unchanged custom recipe. Changing `resources` recreates only that member; changing
  `docker_resources` stops the worker first, replaces only that route's companion,
  and starts the worker after the engine is ready. Do not run `.factory/delete.sh` to
  "fix" an error.
- Installer validation runs before Docker changes; missing/invalid inputs (including
  missing/empty/whitespace-only `PROJECT.md` and unsupported `docker_access` values
  such as `vm`) fail fast. Companion/member/network name ownership and the required
  companion image are preflighted before resources are replaced. Disabling or
  removing a route removes only its companion, route network and socket while
  preserving its data/engine directory and not disturbing other routes.

---

## Step 8b — Routine changes after installation (`team.sh`)

After installation, edit `.factory/global_config.yaml`, the affected role files and
(when needed) `.factory/flow.yaml`, then preview and apply explicitly from the
project root or anywhere:

```sh
.factory/team.sh plan
.factory/team.sh apply
```

`team.sh` resolves its own factory home, requires `.factory-home`, installed
dependencies and a running compatible factory, works from any current directory and
never touches Git metadata. `plan` is strictly read-only (no builds, pulls, Docker
mutation, state writes, key generation, task submission or document updates).
`apply` acquires the installation lock, recomputes and prints the plan, then runs
the ordered, recoverable sequence: preflight/validate/resolve images, stage held
candidates, drain affected members, cut over replacements safely, verify candidates
(model/role/tools/Playwright/engine/image), publish gateway/manager/dashboard outputs,
atomically advance `.factory/runtime/applied.json`, then resume and clean up.

Key behaviors:

- **Add a member**: add its entry and role file. With a compatible installed image
  the preview shows `create ... default image already installed`; gateway, manager
  and dashboard refresh.
- **Change a role's text**: drains only that member, conditionally updates its live
  `AGENTS.md`, verifies and resumes it. Container IDs, gateway routes, workspace/data
  and lessons stay intact; no gateway reload occurs for text-only changes.
- **Change model/tools/image profile/Git/limits/engine settings**: drains and replaces
  only the affected runtime (combined role edits happen in the same drain). Images
  pinned at install stay pinned; a newly requested profile/recipe builds once in
  preflight before any drain.
- **Retire a route**: remove its config (and reassign/remove workflow stages first;
  a remaining stage reference reports its ID and blocks the whole apply before Docker
  changes). Drain, withdraw, stop/retire and remove only its containers/companions,
  while keeping `.factory/members/<route>/{workspace,data}` and retirement digests.
  To restore the same identity, add its config back and pass `--restore <route>` to
  both plan and apply. Retained data is shown in the preview; a fresh identity must
  use a different unused route.
- **Role conflicts**: live API overrides are preserved by default. If the host file
  changed while a distinct live override exists (or there is no baseline), the plan
  blocks with the route and both resolution options. Resolve with
  `--role-source <route>=file` (push host source) or `--role-source <route>=live`
  (accept live override and record the current host digest). Repeat per route.
- **Options**: `--drain-timeout <seconds>` (positive integer, default 300 for the
  whole drain step; timeout reports blocking route/task/queued count and resumes its
  holds); `--restore <route>`; `--role-source <route>=file|live`. Malformed values,
  contradictory choices and options for unrelated routes are rejected (exit `2`).
- **Exit codes**: `0` valid preview/successful apply/recovery/no-op; `2` invalid
  input or blocked plan; `1` execution failure with recovery complete; `3` incomplete
  recovery (`.factory/runtime/pending.json` remains and blocks further applies).
- **Recovery**: an interrupted or failed apply leaves a journal under
  `.factory/runtime/`; run `.factory/team.sh recover` under the same lock. It
  inspects actual Docker/state, rolls back pre-commit changes or finishes committed
  generation cleanup, and a second recovery with nothing pending is a no-op. Never
  edit or delete `.factory/runtime/` manually while it contains a pending operation.
- **Shared changes**: changes to provider, credentials, review key, shared
  `PROJECT.md`/task-guide seeds or the shared UI/runtime/UI image are blocked in
  routine apply, listing affected routes; use an explicit `.factory/install.sh` run.
- **Migration for existing installations**: if the factory was created before Phase
  16 lifecycle state, first run `.factory/install.sh --plan` to preview required
  restarts, potential one-time maintenance downtime and per-route role conflicts
  (accepts the same `--role-source`/`--restore` choices), then `.factory/install.sh`.
  Legacy members cannot enforce admission, so migration schedules a one-time
  maintenance window to quiesce submissions and wait for queued/running work to reach
  zero; it never force-removes active legacy workers. Verified legacy containers may
  be adopted and their IDs recorded until the next needed replacement adds the
  installation label.

`stop.sh`/`delete.sh` fail closed unless `.factory-home`, `runtime/installation-id`
and matching `runtime/applied.json` are present and every owned container/network
is verified; delete acquires the shared lock, checks pending work under it, verifies
mounts/networks and deletes by verified IDs (preserving unrelated resources).

State files are private under `.factory/runtime/` (operator-only, files mode `0600`):
`installation-id`, `applied.json`, `pending.json`, `operations/<operation-id>/` and
`install.lock`. They never store raw Docker inspect output, env values, tokens,
private keys or task content; role backups exist only for the pending operation.

---

## Upgrading an installed factory in place

An installed factory has no Git metadata and may predate this updater. Obtain
the pinned release as a separate checkout or release archive and run its
`upgrade.sh` from that separate release; never copy a fresh source tree over the
existing `.factory/` home or run its `install.sh` over the project.

```sh
./upgrade.sh --target /path/to/project/.factory --plan
./upgrade.sh --target /path/to/project/.factory --apply
```

The target is the installed factory home containing `.factory-home` (normally
`<project>/.factory`). Both legacy layouts are supported: a pre-`team.sh`
install without lifecycle runtime state and a `c271d72` install with
`runtime/applied.json`. The release archive/checkout includes
`release-manifest.json`, which is checked before staging a separate copy of the
new installer and its `tools/install` dependencies (`npm ci` when the release
does not already carry staged modules).

**Preview (`--plan`)** is read-only and leaves the target untouched. It verifies
the target home and installation identity, reads the installed source manifest
when present, and for a pre-manifest install matches managed files against the
bundled known release hashes and flags local modifications. It reports:

- installed source revision separately from the last applied revision (unknown
  versions are reported honestly);
- every managed source file to add/update, whether it is locally modified,
  changed images (member runtime / dashboard source) and migration service
  changes;
- potential downtime and live role conflicts from the existing migration
  preview, plus pending-operation or first-install bootstrap blockers.

Use the same per-route role decisions as `install.sh`: `--role-source
ROUTE=file|live`, `--restore ROUTE` and `--drain-timeout SECONDS`. For example,
a live API-edited role on a pre-lifecycle install with no baseline requires
`--role-source ROUTE=live` (or `=file` to apply the host file). Resolve conflicts
before applying.

**Apply (`--apply`)** acquires the installation writer lock, rechecks the plan
and refuses conflicting pending operations. It journals the original source
files (and source manifest) before replacing only the explicit managed release
list — scripts, installer modules, member runtime source, UI source, templates
and operator guides. It never synchronizes the whole checkout and does not
delete unlisted files. It then runs the existing migration (or verified
bootstrap retry for an interrupted first install), reusing its drain, ownership,
verification and recovery logic. After successful verification it writes the
installed source revision in `runtime/source-manifest.json` and the last
successfully applied revision in `runtime/applied.json`. Routine
`.factory/team.sh apply` changes preserve that applied revision.

Preserved across upgrades: project-root `AGENTS.md`, `.env`, `PROJECT.md`,
`how_to_work_with_tasks.md`, `global_config.yaml`, `roles/`, `flow.yaml`,
`images/` custom recipes, keys, member `members/<route>/{workspace,data}`,
retired route state, API-edited roles/documents, pending lessons and review
credentials. Only the existing migration may publish generated configuration
and state (`members-map.yaml`, workflows, nginx config, UI snapshots).

On failure before commit, the migration rolls back services and upgrade restores
the previous source files and manifest. After commit, cleanup is finished for
the committed generation. If the process is interrupted, re-run the same
external `upgrade.sh --target ... --apply` from the pinned release: the journal
under `runtime/upgrade-pending.json` drives recovery (restore old source or
finish committed cleanup) and then retries the upgrade. `runtime/` is private;
do not edit or delete the journal manually. After a successful upgrade, run
`--plan` again to confirm `No upgrade changes required.` and `team.sh plan` to
verify the published roster and workflow.

---

## Step 9 — Verify installation and review with the user

`install.sh` already checks member health/authenticated status through nginx and UI
reachability at `GET /` and `GET /api/ui/config`. Still verify the actual payloads:

- Base URL: `http://127.0.0.1:9000`
- UI: open `http://127.0.0.1:9000/ui/` (`http://127.0.0.1:9000/` redirects there;
  the browser will prompt for HTTP Basic auth using `UI_USER` / `UI_PASS` from
  `.factory/.env`) — Flow page (stage outline, stage/member settings without
  secrets, provider, rendered `PROJECT.md`, human vs member ownership) and Members
  page (`/ui/members` — health/busy/current task/queue/flags, static image profile
  and Docker state, live container counts and aggregate workload memory/CPU with
  configured limits, on-demand **View containers** and **View logs** panels, and
  each member's own live `AGENTS.md`, `PROJECT.md`, and `how_to_work_with_tasks.md`;
  press Refresh to reload open viewers/details). Without login the UI returns 401.
  Docker log tails can contain sensitive project application data; treat them as
  untrusted text and do not paste them into public places.
- Open `/ui/members` to check that each member card shows its own **Training**
  switch (fresh members On, migrated pre-training members Off), compact review
  counts and expandable **Training history**; exercise the toggle and, if an applied
  change exists, undo with its preview. Open `/ui/lessons` to check that the
  independent human review queue loads. A fresh factory starts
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
- `GET /v1/<route>/environment` (auth required) reports `state: disabled` for
  ordinary members or `ready`/`starting`/`unavailable`/`stale` with container
  counts and aggregate memory/CPU for isolated members. `GET /v1/<route>/containers`
  returns only container id/name/state/status, and
  `GET /v1/<route>/containers/<12-64 hex id>/logs?tail=100` returns a bounded
  redacted tail (`tail` 1-500, max 64 KiB). A failed or timed-out Docker query must
  not break `/health`, `/status`, tasks, documents or lessons.
- For members with `docker_access: isolated`, verify the companion container
  `factory-docker_<route>` is running, the member has
  `DOCKER_HOST=unix:///run/factory-docker/docker.sock` and only the route socket
  mount, and `docker exec factory-<route> docker version`, `docker buildx version`
  and `docker compose version` work. Confirm the companion's inner daemon labels
  with `docker exec factory-docker_<route> docker -H unix:///run/factory-docker/docker.sock info --format '{{json .Labels}}'`
  (this returns a string array such as `["factory.managed=true","factory.role=docker","factory.route=<route>"]`,
  not an object; the worker requires the exact `factory.managed=true`,
  `factory.role=docker` and `factory.route=<route>` labels and refuses cleanup on
  missing, conflicting or mismatched values). The inner version template for
  `docker info` is `{{.ServerVersion}}` (`{{.Server.Version}}` is only for
  `docker version`). Ordinary members have no companion or Docker socket. Never
  probe or run privileged workloads on a shared installation without explicit
  operator approval.
- Verify resource limits on the outer containers when configured:
  `docker inspect --format '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}' factory-<route>`
  and `factory-docker_<route>`. The engine companion's limits bound the aggregate
  nested workloads (and image builds) inside that route's daemon. Nested containers
  enforce their own limits only when requested, for example Compose
  `deploy.resources.limits` or `docker run --cpus --memory`; verify with inner
  `docker inspect` and `docker stats --no-stream`, and compare with host
  `docker stats factory-docker_<route>`. On a target host, a repeatable isolated
  check is to run a bounded CPU/memory workload inside the member's engine, verify
  the nested `HostConfig.NanoCpus`/`Memory` values, keep its aggregate usage below
  the companion limit, and confirm cleanup removes it before the next task. Never
  stress-test a shared installation without explicit operator approval.

Dedicated engine lifecycle and verification:

- Each task shell gets a valid unique `COMPOSE_PROJECT_NAME` (`factory-<route>-<task>`)
  and explicit `DOCKER_HOST`; shell commands strip `DOCKER_CONTEXT` and do not
  inherit provider keys, API tokens, Git key variables or review hashes. Internal
  lifecycle Docker CLI calls also ignore inherited `DOCKER_CONTEXT` and force the
  private route socket. Before claiming work the worker checks engine readiness and
  exact daemon identity on the expected Unix socket and removes abandoned
  containers, named/anonymous volumes and non-builtin networks from that engine.
- After every outcome (success, failure, cancellation, shutdown, or startup after a
  crash) cleanup removes all task workloads in the dedicated engine, including
  standalone runs and overridden Compose names. It preserves `/workspace`, `/data`,
  images and build cache. Failure diagnostics (bounded container status plus log
  tails) are redacted before removal; if the engine cannot be positively identified
  or cleanup fails, the worker refuses new work and reports the error instead of
  claiming success.
- Operator-facing checks: `docker exec factory-docker_<route> docker -H unix:///run/factory-docker/docker.sock ps -aq`
  should be empty after a task settles; images remain: `... docker image ls`.
  `docker logs --tail 100 factory-<route>` and task `error` fields surface bounded
  cleanup failures. `stop.sh` stops members before engines and preserves engine
  cache; `delete.sh` removes owned companion containers and route networks plus
  runtime state (including engine data) without touching unrelated resources.
- To verify cancellation manually in an isolated test factory, start a long task,
  cancel it through `POST /v1/<route>/tasks/<id>/cancel`, confirm the task is
  `cancelled`, then check the inner `ps`/`volume`/`network` lists are clean and the
  next task succeeds. The opt-in smoke test covers limits, route daemon identity,
  stale/standalone/overridden workload cleanup, image/build-cache retention, and two
  consecutive tasks publishing port 3000 without collisions; see `TECH_DETAILS.md`
  for the exact build/smoke command.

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
user, agree on the fix, rerun `.factory/install.sh` (and restart if needed) or use
`.factory/team.sh plan`/`apply` for routine changes, and re-verify. Use
`.factory/team.sh recover` if an apply was interrupted.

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

Copy `.factory/templates/manager-AGENTS.md` → `AGENTS.md` in the project root
(it is based on the short `.factory/MANAGER.md`; shared endpoints are in
`.factory/API.md`, and host operations are in `.factory/OPERATOR.md`) and fill
every `CUSTOMIZE` section from the user-approved plan; review the draft with the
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

If you changed `.factory/flow.yaml` after install, run `.factory/team.sh plan` then
`.factory/team.sh apply` so the published workflow, manager map and UI snapshot update
without restarting unrelated members (and mention this to the user). Ask the user to
review/finalize `AGENTS.md` with you.

---

## Step 11 — Handoff and emergency stop

- **Keep the project directory** containing `AGENTS.md` and the hidden `.factory/`
  factory home (`members/`, `nginx/`, `ui-data/`, `members-map.yaml`, source,
  config, docs, instruction files). After install it is a regular non-git folder
  (the factory clone `.git` was removed); do not delete or move it.
- With the user's confirmation, copy the installation-specific launcher generated at
  `.factory/emergency-stop.sh` somewhere convenient for emergency stops, e.g.:

  ```bash
  cp .factory/emergency-stop.sh ~/factory-stop.sh
  chmod +x ~/factory-stop.sh
  ```

  The launcher embeds the original factory-home path, so a copied launcher still
  targets only this installed factory. It stops nginx first, then `factory-ui`, all
  member workers (including staged/rollback containers), and finally dedicated engine
  companions gracefully, preserving all data, containers, engine cache and
  `.factory/ui-data`. It signals any active apply writer to stop progressing and
  leaves a durable recovery point plus `.factory/runtime/emergency-stop.json`; it is
  not a delete. After an emergency stop, recovery/apply is refused until the operator
  explicitly restarts the factory with `.factory/install.sh` from the project root
  (which starts existing containers, preserves workspace/data and clears the marker).
  Older copy-anywhere emergency scripts that stop by daemon-wide `factory.managed`
  labels should be replaced with the generated launcher.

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
    `.factory/.env`; training review decisions additionally require
    `TRAINING_MANAGER_KEY` (header `X-Training-Manager-Key`) supplied separately
    to the manager, never bundled and never exchanged for the UI/lesson keys. The
    user controls each bot's Training switch and undo on `/ui/members`. Keep only
    the short per-member check in the manager prompt. The manager reads
    `.factory/TRAINING.md` only when that bot has training enabled.
  - project directory and `.factory/` factory home paths, and emergency stop path;
  - how to update: routine team changes use `.factory/team.sh plan` then
    `.factory/team.sh apply` (add/update/replace/retire routes and role text; retire
    keeps data for explicit `--restore`); shared changes (provider, credentials,
    review key, shared `PROJECT.md`/task-guide seeds, shared runtime/UI image) use
    `.factory/install.sh` (or `.factory/install.sh --plan` first for migration).
    For per-member document edits use the member document API (see manager
    `AGENTS.md`); those persist in member `/data` and are not overwritten by install
    reruns or routine role updates unless explicitly resolved with `--role-source`;
  - `.factory/delete.sh` refuses during an active/unresolved apply, stops workers
    before engines, removes only this installation's containers (including companions
    and staged/rollback resources), owned route networks and `factory-net`, and
    deletes factory runtime state under `.factory/` (`members/` including engine
    cache, `nginx/`, `ui-data/`, `members-map.yaml`, `workflows/`,
    `runtime/`) — do not run unless the user explicitly asks; it preserves factory
    source/config/inputs under `.factory/`, `AGENTS.md`, unrelated Docker resources,
    and images such as `team-member:local`, `team-member:debian-full`, custom
    `team-member:custom-*` images, and `factory-ui:local`.
