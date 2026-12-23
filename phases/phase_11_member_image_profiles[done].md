# Phase 11 — Per-member image profiles

**Status** — Done in `eec30cd`.

The installer currently builds one `team-member:local` image and passes its ID to every member. A team should be able to run a lightweight developer alongside a QA member with Debian's broader build toolchain. This phase builds on phase 3 and preserves the member API, private data, documents and lessons.

## Configuration

```yaml
members:
  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    playwright: true
```

| Member setting | Runtime base | Local tag |
| --- | --- | --- |
| Omitted or `default` | `node:24-bookworm-slim` | `team-member:local` |
| `debian-full` | `node:24-bookworm` | `team-member:debian-full` |

Both use Node 24, Pi, the current entrypoint, health checks and tooling. Debian Full supplies a larger Debian userspace. Docker access remains a separate capability in phase 13.

## Implementation

1. Extend strict member validation in `tools/install/config.mjs`. Reject unexpected values with the member path. Keep existing Git and Playwright behavior.
2. Parameterize the runtime stage in `docker/team-member/Dockerfile`. Keep the slim default for standalone builds. Keep the compiler stage independent of the runtime profile, and keep the runtime lightweight for members with Playwright disabled (do not bake Chromium system libraries into every image). Ensure switching profiles with a preserved browser cache still installs the needed system libraries conditionally when Playwright is enabled.
3. Extend the installer Docker client with explicit build arguments. Resolve each distinct profile once before replacing any member. Pass the correct tag and resolved image ID through creation, labels, spec hashing, comparisons and installer summary.
4. Include the profile in the manager map and document it in the example configuration and installation guide. The dashboard follows in phase 15.

## Acceptance

- Existing YAML and explicit `default` select the same build and effective member spec. Unknown profiles fail validation before Docker changes.
- A mixed team sharing two profiles needs two builds. Changing QA's profile preserves `/workspace`, `/data`, roles and lessons. An unchanged developer stays running.
- Test validation and reconciliation with temporary inputs and a fake Docker client. Include an image build or runtime smoke check where available, and verify both Playwright-enabled and Playwright-disabled paths (cached browser libraries installed conditionally on profile change). Record any environment limitations separately from passing tests.

## Review update (phase 12)

- Profile resolution matches only explicitly supported image names; inherited object properties (`constructor`, `toString`, `__proto__`) are rejected as invalid configuration.
- Runtime images stay lightweight when Playwright is disabled. Chromium system dependencies are installed by the entrypoint only for `PLAYWRIGHT=1`, including the preserved browser-cache case after a profile change.
