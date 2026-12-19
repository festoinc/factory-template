# Phase 8 — Project Description (`PROJECT.md`)

Status: done (implemented and committed in `5a77f0f`)
Scope: project-wide description file, member injection, AGENTS.md pointer rule,
manager/installation/template updates. No code changes in this document-only step.

## Goal

Give every team member and the manager the same project-wide description/rules via a
single source of truth, `PROJECT.md`, without duplicating it into every member
instruction file or task prompt.

- `PROJECT.md` is mandatory for an installed factory.
- It is a **separate file** made available to every member container.
- Every `AGENTS.md` (member role instructions and manager instructions) ends with a
  pointer line to that file, so agents are guaranteed to find it.
- The manager follows the same pointer rule as members.

## Locked decisions

1. **Mandatory file:** `PROJECT.md` at the runtime repo root is required. Missing,
   unreadable, or empty `PROJECT.md` → install fails before any Docker changes.
   Nothing secret goes in `PROJECT.md`.
2. **Location/name:** `PROJECT.md` at the runtime repo root; template at
   `templates/PROJECT.md`.
3. **Separate file, not concatenated:** `PROJECT.md` is **not** appended to member
   `AGENTS.md` and is not auto-injected into the Pi prompt text; it exists as its own
   file inside the container and is referenced by path from `AGENTS.md`.
4. **Pointer line (same rule for everyone):** the final line of every `AGENTS.md`
   points to the project description available to that agent:
   - Member staged `AGENTS.md`: `Project details are available in /var/project.md`
   - Manager runtime `AGENTS.md`: `Project details are available in PROJECT.md`
   The placeholder `{link to project md}` resolves to the actual path to `PROJECT.md`
   for that agent (same sentence rule, different accessible path).
5. **Manager follows the same rule:** manager `AGENTS.md` must also end with the
   pointer line to `PROJECT.md` and use it as the canonical project description.

## What `PROJECT.md` contains

A single project-wide document; template sections (installation AI fills from the
user/project and removes instructions/placeholders):

- project name, purpose, product overview, users/customers;
- goals, scope, non-goals;
- architecture/tech stack, repository/workspace layout;
- coding conventions, quality/testing rules;
- security/privacy/operational constraints;
- definition of done/reporting expectations;
- important references/links.

Not included here:

- member-specific duties/responsibilities → keep in `roles/<route>.md`
  (`instruction_file`);
- workflow stages/ownership/gates/transitions → keep in `flow.yaml`;
- runtime secrets/API keys/tokens → `.env` / secrets only.

## Member container changes (implementation requirements)

Members receive the project description as a separate read-only file:

- Installer bind-mounts host `<runtime>/PROJECT.md` → container `/var/project.md`
  (read-only).
- Installer sets `PROJECT_FILE=/var/project.md` and validates the source file.
- Member entrypoint:
  - validates `${PROJECT_FILE}` exists and is readable when set;
  - stages the member role instruction file to `/data/pi-agent/AGENTS.md` as today
    (via `INSTRUCTION_FILE`), without modifying the source role file in the repo;
  - appends the final pointer line to the staged `/data/pi-agent/AGENTS.md`:
    `Project details are available in /var/project.md`
    (blank separator before it; single occurrence);
  - does **not** concatenate `PROJECT.md` content into `AGENTS.md`.
- Existing Pi context isolation stays unchanged: workspace `AGENTS.md` discovery is
  disabled; members read `/var/project.md` on demand when they need project details.
- Standalone/manual team-member runs without `PROJECT_FILE` may keep existing behavior
  (no pointer line), but every member created by `install.sh` must have it.

## Installer changes (implementation requirements)

`tools/install/` + `install.sh` behavior:

1. Validate `PROJECT.md` at repo root before any Docker changes: must exist, be a
   regular non-empty file. Clear error if missing/empty.
2. For every member container add:
   - mount `${runtimeDir}/PROJECT.md:/var/project.md:ro`
   - environment `PROJECT_FILE=/var/project.md`.
3. Include `PROJECT.md` content in the member spec/reconcile hash, so editing
   `PROJECT.md` and rerunning `./install.sh` recreates all member containers (workspace
   and `/data` preserved; modified hash triggers normal recreate path).
4. Unchanged `PROJECT.md` and config → containers stay untouched (existing idempotency).
5. No changes needed to `members-map.yaml` schema or nginx routes for this phase.

## Manager and installation flow changes

- `templates/PROJECT.md` (new): project description template with clear
  fill-in sections and instructions to remove template hints/placeholders; mandatory
  before running install.
- `templates/manager-AGENTS.md`:
  - project description section references `PROJECT.md` as the canonical rules file
    (avoid duplicating the whole description in `AGENTS.md`);
  - ensure the very last line is:
    `Project details are available in PROJECT.md`
    (same pointer rule as members).
- `INSTALLATION.md`:
  - add a required step before `./install.sh` (and renumber later steps): copy
    `templates/PROJECT.md` → `PROJECT.md`, fill it from user/project info, remove
    placeholders/template comments, never put secrets in it;
  - Step 8/managers: verify `AGENTS.md` ends with the pointer line to `PROJECT.md`
    (plus manager reads `PROJECT.md`);
  - validation: `PROJECT.md` exists/non-empty, manager pointer line present, no
    unresolved placeholders; handoff mentions `PROJECT.md` as the project rules source.
- `docker/team-member/README.md`: document `PROJECT_FILE`/`/var/project.md` and pointer
  line behavior.

## Acceptance checklist (for future implementation)

1. Install without `PROJECT.md` (or empty file) fails before Docker changes.
2. With `PROJECT.md`, every member container has `/var/project.md` read-only (same
   content as host `PROJECT.md`) and `PROJECT_FILE=/var/project.md`.
3. Every member's staged `/data/pi-agent/AGENTS.md` contains its role instructions
   followed by the final line
   `Project details are available in /var/project.md`; `PROJECT.md` content is not
   embedded in `AGENTS.md`.
4. Editing `PROJECT.md` + rerunning `./install.sh` recreates all member containers,
   preserves workspace/`/data`, and the new file content is visible; unchanged rerun
   keeps containers.
5. Manager `AGENTS.md` generated from the template ends with
   `Project details are available in PROJECT.md`; manager is told `PROJECT.md` is
   canonical project description/rules and can read it at runtime root.
6. No secrets in `PROJECT.md`, no workspace auto-context leaks, existing nginx/API/auth
   behavior unchanged; install/stop/delete scripts remain consistent.

## Out of scope

- No automatic summarization/embedding of `PROJECT.md` into prompts.
- No flow `owner` changes (`owner: human`/`member` stays Phase 7).
- No change to REST API, nginx, team-member SQLite/Pi session model, or manager task
  tracking.
- No code/template edits performed as part of this planning document.
