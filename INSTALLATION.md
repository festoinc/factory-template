# First Installation — Instructions for the AI Agent

You are installing the Local Agent Factory for the first time on this machine.
Follow these steps in order. See `TECH_DETAILS.md` for architecture and script details.

## Safety rules (read first)

- **Never print, echo, log, or paste secrets** (`PROVIDER_API_KEY`, `MEMBER_API_TOKEN`,
  git private keys) into the chat or command output. Do not use `set -x` around secret
  handling.
- **Never commit `.env`** (it is gitignored).
- **Do not run `./delete.sh`** during installation. It permanently deletes managed
  containers and all factory data (workspaces, SQLite/Pi sessions, Playwright cache,
  keys, generated config). Only run it on explicit user request.
- **Keep the cloned/copied repo directory as the persistent runtime directory.** It
  contains `.factory/` (member workspaces + data), `members-map.yaml`, generated nginx
  config, `.env`, `global_config.yaml`, `PROJECT.md`, instruction files, `AGENTS.md`,
  and `flow.yaml`. Do not delete or move it after install. (You can clone additional
  copies elsewhere, but not the runtime copy.)
- One factory per Docker host: fixed container names (`factory-nginx`,
  `factory-ui`, `factory-<route>`), network `factory-net`, and port
  `127.0.0.1:9000`.
- Never touch unrelated Docker containers/networks/images or run `docker system prune`.
- Do not hand-edit generated `members-map.yaml` or `.factory/nginx/members.conf`; edit
  inputs (`global_config.yaml` / `PROJECT.md` / instruction files / `.env`) and re-run
  `./install.sh`.

## Step 0 — Preflight

Run from the repo root (or before cloning, check the machine):

```bash
docker info
node --version     # must be >= 20
npm --version
docker ps -a --filter label=factory.managed=true
```

Also confirm:

- Docker daemon is reachable and current user can use it.
- Network access works (first run needs `npm ci`, Docker base image/nginx pulls, and
  package installs inside the image build).
- Enough disk space for the image build and each member's `.factory/members/<route>/`
  data (Playwright members each download their own Chromium into their own `/data` on
  first start).
- Port `127.0.0.1:9000` is free.
- **If any managed factory containers already exist**, stop and ask the user whether
  they want an update/reinstall of the existing factory (re-running `./install.sh`
  preserves data) or are on the wrong host. Do not run `delete.sh` without explicit
  instruction.

## Step 1 — Copy the repo locally

Clone or copy the factory repo to a **persistent** runtime directory (for example
`~/factory`) and `cd` into it. All remaining commands run from that directory unless
noted.

## Step 2 — Create `.env`

```bash
cp .env.example .env
chmod 600 .env
```

Fill in exactly these two keys:

- `PROVIDER_API_KEY` — the AI provider API key supplied by the user. It is passed to
  every member as `PROVIDER_API_KEY`; only one provider/key is supported.
- `MEMBER_API_TOKEN` — the bearer token for member `/api/v1/*` calls, shared by all
  members through nginx. Ask the user for it, or generate a strong random value (e.g.
  `openssl rand -hex 32`). Callers must send it as
  `Authorization: Bearer <MEMBER_API_TOKEN>`.

Never echo or print these values; never commit `.env`.

Confirm with the user the provider id (e.g. `anthropic`, `openai`, `deepseek`) that
matches the key, and agree on valid model ids for each member (needed in
`global_config.yaml`). If unclear, ask the user.

## Step 3 — Plan the members with the user

Before creating files, propose and confirm with the user:

- **Route name** per member: the key in `global_config.yaml`; must match
  `^[a-z0-9][a-z0-9-]*$`. `nginx` is reserved and cannot be used as a route name.
- **Purpose / role** of each member (determines its instruction file).
- **Model** per member (valid model id for the chosen global provider).
- **Playwright**: on/off per member. Note each Playwright member downloads Chromium
  into its own `/data` on first start (time + disk per member).
- **Git** (optional): `git_access` true/false, plus `git_repo` and one of
  `git_ssh_key` / `git_ssh_key_file` if git access is needed.
- Resource/rate-limit impact of the number of members (each is its own container
  running a Pi agent; each Playwright member adds a browser). Keep the roster to what
  the user actually needs.

## Step 4 — Create instruction file for each member

For every planned member, create its instruction file (e.g. `roles/<route>.md`,
relative to the repo root) containing:

- who the member is, its responsibilities and boundaries;
- what "done" means for its tasks, expected outputs/artifacts;
- any project/tool/process constraints.

This file is mounted into the container and used as the member's `AGENTS.md`. Paths
are resolved relative to the repo root; missing files cause install to fail. Do not
put secrets in instruction files.

## Step 5 — Create `global_config.yaml`

```bash
cp global_config.example.yaml global_config.yaml
```

Edit it:

- Top level: `provider: <provider id>` (required, global for every member).
- `members`: map keyed by **route name** (required, at least one). Each member:
  - `model`: required model id;
  - `instruction_file`: required path relative to repo root (must exist);
  - `playwright`: optional bool, default `false`;
  - optional git fields: `git_access` (bool, default `false`), `git_repo`,
    `git_ssh_key` (raw/base64 PEM content), `git_ssh_key_file` (path relative to repo
    root or absolute; must exist).
- Unknown/extra keys are rejected so typos fail fast. Do not put `PROVIDER_API_KEY`
  or `MEMBER_API_TOKEN` in this file.

Re-check that every `instruction_file`/`git_ssh_key_file` exists before installing.

## Step 6 — Create `PROJECT.md` (mandatory)

`PROJECT.md` at the runtime repo root is the mandatory project-wide description and
rules file shared by the manager and every member. Before running `./install.sh`:

```bash
cp templates/PROJECT.md PROJECT.md
```

Fill every section from the user/project information:

- project name, purpose/product overview, users/customers;
- goals, scope, non-goals;
- architecture/tech stack, repository/workspace layout;
- coding conventions, quality/testing rules;
- security/privacy/operational constraints;
- definition of done/reporting expectations;
- important references/links.

Rules:

- Remove all template comments, instructions, and placeholders (e.g. `[CUSTOMIZE: ...]`)
  and make sure the file is non-empty.
- Never put secrets in `PROJECT.md`: no `PROVIDER_API_KEY`, `MEMBER_API_TOKEN`, API
  keys, tokens, passwords, private keys, or `.env` values. Keep secrets in `.env` or
  the secrets mechanism.
- Keep member-specific duties in each member's instruction file (Step 4) and workflow
  stages/ownership/gates in `flow.yaml`; do not duplicate them in `PROJECT.md`.
- Confirm `PROJECT.md` is a regular, non-empty file at the runtime repo root before
  continuing. `./install.sh` validates it (missing, empty, or whitespace-only fails
  before any Docker changes).
- Do not commit a runtime `PROJECT.md` to the factory repo if you are working in the
  factory template checkout; the template stays at `templates/PROJECT.md`.

## Step 7 — Run `./install.sh`

```bash
./install.sh
```

- Run with a generous timeout: first run installs host-side installer deps (`npm ci`),
  builds `team-member:local` from `docker/team-member` and `factory-ui:local` from
  `ui/`, pulls nginx/base image layers, creates
  `.factory/members/<route>/{workspace,data}`, the `factory-net` network, member
  containers, the read-only UI snapshot `.factory/ui/`, `factory-ui`, and
  `factory-nginx`, then waits for health. Members with `playwright: true` may download
  Chromium at startup; first install can take several minutes. Do not kill it
  prematurely.
- UI snapshot/redeploy rule: `factory-ui` reads `.factory/ui/` (sanitized flow,
  `PROJECT.md`, member metadata/settings, per-member effective `AGENTS.md`) at
  startup only. Changes to `flow.yaml`, `PROJECT.md`, `global_config.yaml`, or role
  instruction files are **not** live in the UI; rerun `./install.sh` to regenerate the
  snapshot and recreate `factory-ui` when its snapshot or image changed. An unchanged
  rerun keeps the existing `factory-ui` container. Member status is polled live every
  60 seconds through nginx and does not need a redeploy.
- The `factory-ui` container has no host port, mounts only `.factory/ui:/ui-data:ro`,
  receives `MEMBER_API_TOKEN` as backend-only env, and uses
  `GATEWAY_URL=http://factory-nginx`. Never put secrets in UI inputs; responses and
  built assets must not contain tokens or keys.
- It must exit `0` and print the success summary (gateway URL/routes/map path).
- On failure: read the printed error/logs, fix `.env`, `global_config.yaml`,
  `PROJECT.md`, or instruction files, then rerun `./install.sh`. Re-running is
  idempotent: unchanged containers are kept, changed config/image/instruction/
  `PROJECT.md` content recreates only affected members (all members when `PROJECT.md`
  changes), workspace and `/data` persist. Do not run `delete.sh` to "fix" an error.
- Installer validation runs before Docker changes; missing/invalid inputs (including
  missing/empty/whitespace-only `PROJECT.md`) fail fast.

## Step 8 — Verify installation

`install.sh` already checks that each member's health and authenticated status work
through nginx, and that the UI is reachable at `GET /` and `GET /api/ui/config`
through nginx. Still verify the actual status payload for every route and the UI:

- Base URL: `http://127.0.0.1:9000`
- UI: open `http://127.0.0.1:9000/` — the read-only **Flow** page (stage outline,
  stage/member settings without secrets, provider, rendered `PROJECT.md`) and
  **Members** page (`/members` — health/busy/current task/queue/flags and each
  member's own effective agent markdown). If `flow.yaml` did not exist during the
  first install, create it and rerun `./install.sh` to refresh the UI snapshot.
- Health (no auth): `GET /v1/<route>/health` → `200 {"ok":true}`
- Status (auth required): `GET /v1/<route>/status` with header
  `Authorization: Bearer <MEMBER_API_TOKEN>` (read the token from `.env`; do not print
  it).

For each member confirm in the status JSON:

- `model_ready: true`; provider/model match the configuration;
- `playwright_enabled` matches config, and when enabled `playwright_ready: true`
  (if `playwright_ready: false`, inspect `docker logs --tail 100 factory-<route>` and
  restart the container to retry startup, then re-check);
- `git_access` matches config.

Also confirm the project description wiring:

- Every member container has `PROJECT.md` mounted read-only at `/var/project.md`
  (same content as host `PROJECT.md`) and env `PROJECT_FILE=/var/project.md`.
- Every member's staged `/data/pi-agent/AGENTS.md` contains its role instructions
  followed by a blank line and the final line
  `Project details are available in /var/project.md`; `PROJECT.md` content is not
  embedded in `AGENTS.md`.

If anything is wrong: inspect `docker logs --tail 100 factory-<route>` (never print
secrets), fix the input, rerun `./install.sh` (and restart if needed), re-verify.

Optional end-to-end check (ask the user first; uses provider tokens): submit one tiny
task to one member, e.g. `POST /v1/<route>/tasks` with
`{"message":"Reply with exactly OK. Do not modify files."}`, poll
`GET /v1/<route>/tasks/<task_id>/wait?timeout=30` until terminal (`done` or `failed`),
and check the result/final text. This confirms provider key + model end-to-end.

## Step 9 — Create manager `AGENTS.md` and `flow.yaml`

The manager is a Pi session started from the runtime repo root; Pi auto-loads
`AGENTS.md` there, reads `PROJECT.md` as the canonical project description/rules,
and follows `flow.yaml` as the project workflow.

1. Ask the user for the project goal and the idea → production flow if not already
   known: stages, whether each stage is handled by the **human** or a **member**,
   which member route handles each member stage, expected outputs, acceptance
   criteria, approval gates, and failure/loop-back expectations. Mark ownership up
   front: `owner: human` for decisions/manual work the user must do (the manager
   must never assign these to a member), `owner: member` + `member: <route>` for
   member-container work. Member routes must come from `members-map.yaml`.
2. Copy `templates/flow.yaml` → `flow.yaml` in the runtime repo root and customize it:
   - replace/remove example stages to match the project; keep stage `id` values unique;
   - every stage must declare `owner: member` or `owner: human`;
   - `owner: member` stages require `member` to be a route present in
     `members-map.yaml`;
   - `owner: human` stages must NOT have a `member` field; the manager handles them
     by asking the user, never by submitting a member task;
   - `gate: human` is a separate optional approval checkpoint after a stage and is
     not ownership;
   - fill `goal`, `instructions`, `inputs`, `outputs`, `acceptance`, `gate`, `next`,
     and `on_failure`;
   - remove example/template comments that do not apply.
3. Rerun `./install.sh` after creating or changing `flow.yaml` (and after any
   `PROJECT.md`/role instruction changes) to refresh the `.factory/ui/` snapshot so the
   Flow page shows the stages. The UI never reloads these files live.
4. Copy `templates/manager-AGENTS.md` → `AGENTS.md` in the runtime repo root and fill
   every `CUSTOMIZE` section:
   - project name and any manager-specific notes; keep `PROJECT.md` at the runtime
     repo root as the canonical project description/rules source and do not duplicate
     its contents in `AGENTS.md` (the manager reads `PROJECT.md` at runtime);
   - member roster table (route, role/use-for, instruction file) from
     `members-map.yaml` and the Step 4 instruction files;
   - workflow/flow reference (the manager reads `flow.yaml` at runtime);
   - task tracking: ask the user which tracker to use and how. Default suggestion is
     GitHub Issues via `gh` (repo, labels, optional project board), with rules for
     creating/updating/closing task items. Fill in the user's chosen tracker; if none
     is configured, say to ask the user before tracking.
   - Remove the template header comment and every `CUSTOMIZE` marker/placeholder; keep
     the stable runtime/REST/safety sections. Do not put secrets in `AGENTS.md` or
     `flow.yaml`. Ensure the **very last line** of `AGENTS.md` is exactly
     `Project details are available in PROJECT.md` with no content after it.
5. Validate: no `CUSTOMIZE`/`[CUSTOMIZE` placeholders remain in `AGENTS.md` or
   `PROJECT.md`; `PROJECT.md` exists at the runtime repo root and is non-empty;
   `AGENTS.md` ends with the exact final line
   `Project details are available in PROJECT.md` (no trailing content after it);
   every stage in `flow.yaml` has a valid `owner`; every `owner: member` route exists
   in `members-map.yaml`; no `owner: human` stage has a `member`; all three files
   (`PROJECT.md`, `AGENTS.md`, `flow.yaml`) are at the runtime repo root.

## Step 10 — Handoff and emergency stop

- **Keep the runtime repo directory** (with `.factory/`, `members-map.yaml`, `.env`,
  `global_config.yaml`, `PROJECT.md`, instruction files, `AGENTS.md`, `flow.yaml`).
  Do not delete it.
- Copy `stop.sh` somewhere convenient for emergency stops, e.g.:

  ```bash
  cp stop.sh ~/factory-stop.sh
  chmod +x ~/factory-stop.sh
  ```

  `stop.sh` works from anywhere (it finds containers by Docker labels) and stops nginx
  first, then `factory-ui` and all members, gracefully, preserving all data and
  containers (including `.factory/ui`). It is not a delete. Re-running `./install.sh`
  from the runtime directory starts the existing containers again and preserves
  workspace/data.

- Report to the user (without printing secrets):
  - installation succeeded; gateway base URL `http://127.0.0.1:9000` and read-only UI
    at `http://127.0.0.1:9000/` (Flow and Members pages);
  - generated `members-map.yaml` path and configured route names;
  - manager files `AGENTS.md`, `flow.yaml`, and `PROJECT.md` at the runtime repo root
    (`PROJECT.md` is the canonical project description/rules source, also available
    to members read-only at `/var/project.md`), and the configured task tracker;
  - start the manager Pi session from the runtime repo directory so `AGENTS.md` loads;
  - authenticated calls require `Authorization: Bearer <MEMBER_API_TOKEN>` from `.env`;
  - runtime directory path and emergency stop path;
  - how to update: edit config/instructions/`PROJECT.md`/`flow.yaml`/`.env` and rerun
    `./install.sh` (data preserved; UI snapshot/container refreshes only on rerun);
  - `./delete.sh` fully wipes managed containers (including `factory-ui`), `.factory/`
    (including the `.factory/ui` snapshot), and `members-map.yaml` (do not run unless the
    user explicitly asks); it preserves images such as `factory-ui:local`.
