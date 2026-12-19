# Phase 9 — Simple UI

Status: done (implemented and committed in `3387a56`)
Scope: new local read-only web UI (`factory-ui`), two pages (Flow, Members), nginx
routing, snapshot data for static content, 60s status polling, install/stop/delete
lifecycle. No UI mutations.

Depends on: Phase 6 (`flow.yaml`, manager/config), Phase 7 (stage `owner`), Phase 8
(`PROJECT.md`, member pointer line), Phase 3/4/5 install/stop/delete/nginx.

## Goal

A small, clean local dashboard showing:

1. **Flow** — vertical flow diagram/outline of `flow.yaml`, each stage expandable with
   all stage settings, member settings, and global project context.
2. **Members** — all team members with health/current task state (polled every 60s)
   and each member's own agent markdown file viewable on its member card.

View-only, no authentication, local-only (`127.0.0.1`). No task/member actions.

## Locked decisions

- **Delivery (1a):** new `factory-ui` container on `factory-net`, built locally by
  `install.sh` from repo source (`ui/`), no host port. Nginx proxies `/` and
  `/api/ui/...` to it so the UI is at `http://127.0.0.1:9000/`; existing
  `/v1/<route>/...` member routes stay unchanged. Managed by `install.sh`, `stop.sh`,
  `delete.sh` like other factory containers.
- **Frontend stack (11):** React + Tailwind CSS + shadcn/ui components, built with
  Vite; static assets served by the Node backend (no external CDN at runtime).
- **Access/security (2):** local-only through nginx loopback bind, no login/auth.
  Browser and public API responses never contain `MEMBER_API_TOKEN`,
  `PROVIDER_API_KEY`, git keys, or other secrets. UI backend holds
  `MEMBER_API_TOKEN` only to call member APIs through nginx.
- **View only (3):** no edit/start/stop/cancel/task-create buttons or mutation
  endpoints. UI is a monitoring/diagnostic view.
- **Files/content (5):** agent markdown is only displayed on the Members page, for the
  particular member being viewed (not on Flow page). UI does not display manager
  `AGENTS.md`. Flow page shows global project context including provider and
  `PROJECT.md` per item 4.
- **Layout (6):** vertical flow diagram/outline (stages stacked in order with
  connectors/branch info); not an auto-layout graph.
- **Config freshness (7):** UI shows a snapshot created at deployment time. Changes to
  `flow.yaml`, `PROJECT.md`, member settings, or agent markdown files appear only
  after redeploying (`./install.sh` rerun/recreate `factory-ui`); they do not appear
  live via polling.
- **Polling (9):** backend polls members every 60s in background; frontend polls the
  cached status endpoint every 60s, plus manual refresh. Always-on 60s backend poll;
  no overlapping polls; no SSE/websockets.
- **Route path for member calls (10):** UI backend calls members **through nginx**
  (internal nginx endpoint on `factory-net`), not directly to member containers.
- **Container lifecycle (12):** included in install/stop/delete; labels
  `factory.managed=true`, `factory.role=ui`; local image `factory-ui:local`; image
  preserved by delete like other images.
- **File access (13):** UI container gets only an allowlisted read-only data snapshot
  (no `.env`, no provider key, no git SSH keys); backend gets `MEMBER_API_TOKEN` as
  env only for upstream member calls.

## UI pages

### Page 1 — Flow

- Vertical diagram/outline of `flow.yaml` stages in order, with owner badges
  (`human` / `member`), member route badge for member stages, and transition labels
  (including conditional `next` branches, e.g. pass/fail).
- Each stage is expandable/collapsible and shows all stage settings:
  - `id`, `name`, `owner` (`member`/`human`), `member` route (or "human — no member"),
    `goal`, `instructions`, `inputs`, `outputs`, `acceptance`, `gate`, `next`
    (including `{when, to}` branches), `on_failure`.
  - Member settings for the stage's member (from sanitized config): `docker_name`,
    `base_path`, `model`, `playwright`, `git_access`, `git_repo`, `instruction_file`.
    Never SSH key values/paths or other secrets.
  - For `owner: human` stages: clear "Human-owned — not delegated" display; member
    settings omitted.
- Global project context section (viewable/collapsible):
  - global `provider` and configured members overview;
  - `PROJECT.md` rendered as markdown (project description/rules).
- Flow page does **not** show member agent markdown files or manager `AGENTS.md`.
- Nice, clean shadcn-style cards, badges, separators, accessible expand/collapse,
  responsive layout, loading/error/empty states.

### Page 2 — Members

- Lists every configured member (routes from `members-map.yaml`), each card/row shows:
  - route, docker container name, model;
  - health state badge:
    - **healthy** — `/health` 200 and `/status` 200, `model_ready: true`, and if
      `playwright_enabled` then `playwright_ready: true`;
    - **degraded** — service reachable (`/health` and `/status` 200) but
      `model_ready: false` or (when enabled) `playwright_ready: false`;
    - **unreachable/offline** — health/status request fails, times out, returns
      non-200 (e.g. 502/503/401), or container/route missing;
  - busy/idle state, `current_task_id`; when busy, current task status, short message
    preview, started time (looked up via task endpoint);
  - queue counts (`queued`, `running`, `done`, `failed`, `cancelled`, `interrupted`)
    and top-level queued/running counts;
  - flags: `model_ready`, `playwright_enabled`, `playwright_ready`, `git_access`;
  - last checked/updated timestamp; optionally session id/uptime from `/status`.
- **Agent MD per member:** each member card has an expandable/viewer section that
  loads and renders only that member's agent markdown (effective `AGENTS.md` content
  for that member: role instructions, plus Phase 8 pointer line if present). Markdown
  rendered safely (no raw HTML execution); optional raw/copy view. No manager
  `AGENTS.md`; no other members' agent files on this card.
- Status display auto-updates every 60s; manual Refresh re-fetches latest cached
  snapshot; show "last updated" and polling errors clearly.

## Architecture

### Components

- `ui/` (new): React + Vite + Tailwind + shadcn/ui frontend and a small Node 24
  backend (ESM) serving built static files + JSON API. Pinned deps + lockfile.
- `factory-ui:local`: local image built during `./install.sh`; Node 24 runtime; runs
  backend on an internal port (e.g. 3000) listening only on `factory-net`; no host
  port; Docker `HEALTHCHECK` against backend `/health`; labels `factory.managed=true`,
  `factory.role=ui`, config/snapshot hash.
- `factory-nginx`: generated config adds UI routes:
  - `/api/ui/...` → UI backend;
  - `/` → UI backend (SPA static assets with fallback to index);
  - existing `/v1/<route>/...` and exact health locations remain unchanged.
- Backend API (read-only):
  - `GET /health` — UI process health (also Docker healthcheck);
  - `GET /api/ui/config` — snapshot data: provider, `PROJECT.md` markdown, flow
    stages/settings, member metadata/settings (sanitized), plus snapshot version/time;
  - `GET /api/ui/status` — latest backend-polled member status snapshot +
    `lastUpdated`, poll state/errors;
  - `GET /api/ui/members/:route/agents` — only that member's agent markdown content
    (rendered client-side).
  - No mutation endpoints.
- UI backend internal gateway: `http://factory-nginx` (port 80) on `factory-net`; calls
  `/v1/<route>/health`, `/v1/<route>/status` (with `Authorization: Bearer
  $MEMBER_API_TOKEN`), and `/v1/<route>/tasks/<current_task_id>` for busy members.
  Never calls member containers directly. Never logs/returns tokens.

### Static data snapshot / redeploy rule

- `./install.sh` writes a sanitized read-only snapshot under `.factory/ui/` (e.g.
  `flow.yaml`, `PROJECT.md`, sanitized settings JSON without git keys, per-member
  effective `AGENTS.md` copies). UI container mounts `.factory/ui` read-only at
  `/ui-data`. No `.env`, provider key, git SSH keys, or `.factory/members` data are
  mounted.
- UI reads config/flow/agent snapshot at startup only. Changes to source files are
  picked up only when `./install.sh` regenerates the snapshot and recreates/restarts
  `factory-ui` (snapshot content included in UI config hash). Polling does not reload
  static snapshot data.
- Status polling continues live every 60s independent of snapshot/deploy.

### Polling algorithm

- Backend starts one immediate poll (with retry/short backoff while nginx starts),
  then runs every 60s; never overlaps a poll with a previous unfinished one.
- For each member, timeout-bounded parallel requests through nginx:
  `/v1/<route>/health`, `/v1/<route>/status`, plus `/v1/<route>/tasks/<id>` if busy.
- Cache last successful per-member result plus per-member errors; overall
  `lastUpdated`. Poll responses are served from cache; browser never triggers a fan-out
  poll every request.
- Frontend fetches `/api/ui/status` on load and every 60s; manual Refresh re-fetches
  immediately. Show stale/last-updated/error states clearly.

## Lifecycle/integration changes (implementation requirements)

- `install.sh` / `tools/install/`:
  - build `factory-ui:local` locally; generate `.factory/ui` snapshot; validate/wait
    UI health; start/reconcile `factory-ui` on `factory-net` before nginx reload so
    nginx can resolve `factory-ui`;
  - generated nginx config includes UI root/API locations; existing member config
    intact;
  - add UI verification to install health (`GET /` / `GET /api/ui/config` 200) and
    keep UI container unchanged when snapshot/image unchanged, recreate when changed;
  - fail install clearly if UI build/health fails (phase-specific failure); no secrets
    in logs.
- `stop.sh`: also stop `factory.role=ui` containers gracefully (after nginx, like other
  roles); preserve `.factory/ui` and other data; idempotent/error behavior unchanged.
- `delete.sh`: all managed containers already selected by label; ensure UI is stopped
  gracefully and removed; `.factory/ui` is deleted with `.factory/`; images preserved.
- `README.md`/`INSTALLATION.md`: document UI URL (`http://127.0.0.1:9000/`) and that
  config changes require redeploy; no UI secrets.
- Existing `/v1/<route>/...` API behavior/auth/health unaffected.

## Acceptance checklist

1. After install, `http://127.0.0.1:9000/` serves the React UI (Flow/Members pages) and
   existing member `/v1/<route>/...` routes still work unchanged.
2. Flow page renders vertical stage outline with human/member badges, transitions
   including conditional branches, all stage settings, member settings (no secrets),
   global provider and rendered `PROJECT.md`; no agent md on Flow page; human stages
   clear/no member.
3. Members page lists all members with health states (healthy/degraded/unreachable),
   busy/idle, current task/status/message/queue counts/flags/last updated; polling runs
   server-side every 60s through nginx (not direct member calls); browser polls cached
   `/api/ui/status` every 60s; no overlapping polls; survives members being down.
4. Each member card can view only that member's agent md (rendered markdown; optional
   raw), no manager `AGENTS.md`.
5. Editing `flow.yaml`/`PROJECT.md`/settings/agent md does not change UI until
   `./install.sh` rerun; after redeploy snapshot updates and UI shows new content;
   statuses still live.
6. UI container has no host port; nginx exposes UI only on `127.0.0.1:9000`; no `.env`
   or secret-bearing files mounted; API responses/JS never contain `MEMBER_API_TOKEN`
   or `PROVIDER_API_KEY`; backend calls through nginx with Bearer token.
7. `stop.sh` stops UI with others preserving data; `delete.sh` removes UI/snapshot
   with other managed containers/network; reinstall recreates fresh UI.
8. UI has no write actions/endpoints; no auth/login (loopback only); build works
   offline at runtime (no CDN dependency).

## Out of scope

- Editing configs/flow/instructions, starting/stopping members, creating/cancelling
  tasks via UI.
- Login/authentication/remote exposure beyond `127.0.0.1`.
- WebSockets/SSE/live config reload; only 60s polling and redeploy snapshot.
- Manager `AGENTS.md` display; task history page; full DAG layout engine.
- Code implementation in this document step.
