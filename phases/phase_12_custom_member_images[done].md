# Phase 12 — Custom member images

**Status** — Done in `eec30cd`.

After phase 11, an administrator can supply a Dockerfile for tools that the built-in profiles lack. The factory still provides the member runtime.

## Configuration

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

## Implementation

1. Require `dockerfile` only with `image: custom`. Resolve relative to the factory home before and after relocation. Use a dedicated subdirectory under `images/` as the build context. Reject absolute paths, traversal, missing or nonregular files and symlink escapes. Keep factory secrets, member state and the project root outside the context.
2. Support extending either built-in member image. Prepare local parents first. Build once per distinct recipe and context, with stable collision-resistant local tags. Use Docker's cache and the resulting image ID so changes to copied inputs also apply on reinstall.
3. Before replacing members, check the custom image for the factory entrypoint, health check, compatible user, Node 24, Pi and required application files. Give actionable errors. Run probes without real credentials, host mounts or a network. Preserve the existing runtime contract for workspaces, task execution, documents and lessons.
4. Provide a working example and document trust requirements. The administrator controls the recipe and build inputs. A custom image receives member credentials at runtime. Compatibility checks cannot establish whether an image is trustworthy.

## Acceptance

- Close two gaps found in phase 11 review while extending the profile resolver. Match only explicitly supported image names, rejecting inherited properties such as `constructor`, `toString` and `__proto__`. Generate each invalid YAML test from the original fixture so every case exercises its intended value.
- Preserve the lightweight default for members with Playwright disabled. Keep Chromium system dependency installation conditional on Playwright use, including a cached browser after a profile change. Update the phase 11 documentation and verify the enabled and disabled paths.
- Test valid, missing, mismatched and escaping paths, shared recipes, different contexts, build failures and incompatible images. A failed preflight leaves running members in place.
- Verify a recipe adding one tool can start the member and pass its health check where Docker is available. The manager sees the profile. Never include Dockerfile contents or credentials in the dashboard.
- Reinstalling after changing a recipe updates only members using changed images. Standard profiles remain usable without any `images/` directory.
