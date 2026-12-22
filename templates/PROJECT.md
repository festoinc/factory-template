<!--
TEMPLATE — PROJECT.md

Copy this file to the project root as `PROJECT.md`, fill in every section
from the user/project information, and remove all template comments, instructions,
and placeholder markers before running `./install.sh`. After installation, factory
files (including this file) move into `.factory/`.

`PROJECT.md` is the canonical host source of truth for project-wide description
and rules. The manager reads it at `.factory/PROJECT.md` after installation (project
root before installation). Each team member container gets its own persistent copy
at `/var/project.md` (stored at `/data/docs/project.md`), seeded from the host
`.factory/PROJECT.md` on first install/start. Members read `/var/project.md` and may
have their per-container copy updated through the member document API; those edits
never change the host `.factory/PROJECT.md` or other members' copies. Both manager
and member instructions end with a pointer to the project details path.

Rules:
- `PROJECT.md` is mandatory for an installed factory and must be non-empty.
- Never put secrets in this file: no API keys, tokens, passwords, private keys,
  credentials, or `.env` values. Keep secrets in `.env` or the secrets mechanism.
- Do not duplicate member-specific duties here; keep those in each member's role
  instruction file (`instruction_file` / `roles/<route>.md`).
- Do not duplicate workflow stages, ownership, gates, or transitions here; keep
  those in `flow.yaml`.
-->

# [CUSTOMIZE: Project name] — Project Description

## Purpose and product overview

[CUSTOMIZE: In a few paragraphs, describe what this project is, the problem it
solves, the product or service it delivers, and what success looks like.]

## Users and customers

[CUSTOMIZE: Describe the target users, customers, and other stakeholders, their
main needs, and how they use or benefit from the product.]

## Goals

[CUSTOMIZE: List the concrete goals this project is trying to achieve. Prefer
measurable or verifiable outcomes.]

- [CUSTOMIZE: Goal 1]
- [CUSTOMIZE: Goal 2]

## Scope

[CUSTOMIZE: Describe what is in scope for this project and what the team is
expected to build or operate.]

- [CUSTOMIZE: In-scope item 1]
- [CUSTOMIZE: In-scope item 2]

## Non-goals

[CUSTOMIZE: List what is explicitly out of scope, so members and the manager do
not expand the work unnecessarily.]

- [CUSTOMIZE: Non-goal 1]
- [CUSTOMIZE: Non-goal 2]

## Architecture and tech stack

[CUSTOMIZE: Describe the high-level architecture, components, data flows,
interfaces, and the core technologies, languages, frameworks, services, and
external integrations used by the project.]

## Repository and workspace layout

[CUSTOMIZE: Describe the important directories and files in the repository,
where source code, tests, docs, configuration, and generated artifacts live, and
any workspace conventions members must follow. Remember each member has its own
`/workspace` and `/data`; do not assume shared workspaces.]

## Coding conventions

[CUSTOMIZE: Document language/style conventions, naming rules, formatting and
linting expectations, error-handling patterns, dependency policies, commit/PR
conventions, and any project-specific implementation rules.]

## Quality and testing rules

[CUSTOMIZE: Describe required tests and checks (unit/integration/end-to-end),
how to run them, coverage or acceptance expectations, build/CI requirements, and
what evidence must be reported before work is considered done.]

## Security, privacy, and operational constraints

[CUSTOMIZE: Describe applicable security, privacy, compliance, and operational
requirements (data handling, auth, access rules, deployment/runtime constraints,
rate limits, cost limits, backups, and prohibited actions). Never include actual
secrets here.]

## Definition of done and reporting expectations

[CUSTOMIZE: Define what "done" means for this project and how members must
report results: required evidence, tests run, artifacts/paths, known limitations,
and how blockers or failures should be communicated.]

## Important references and links

[CUSTOMIZE: List links or paths to key documents, designs, specifications,
repositories, dashboards, and other references the team should consult.]

- [CUSTOMIZE: Reference 1]
- [CUSTOMIZE: Reference 2]
