# Phase 13 — Dedicated Docker engines for QA

**Status** — Done in `eec30cd`. Live verification of privileged Docker-in-Docker workloads remains outstanding.

After phases 11 and 12, allow a trusted QA member to build and run a Compose project with its own Docker engine. The image controls installed tools. The administrator grants Docker access separately.

```yaml
members:
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
    playwright: true
```

## Runtime design

- Accept `disabled` by default and `isolated` by explicit selection. Reject other values including the future `vm` mode. Provide the Docker CLI, Buildx and Compose plugin to enabled members across all profiles.
- Provision one versioned Docker-in-Docker companion per enabled route. Use dedicated factory labels, a collision-safe name, separate engine data and a per-route Unix socket shared only with that member. Set `DOCKER_HOST` explicitly. Disable the daemon's TCP listener. Never mount the host Docker socket or grant the member privileged mode.
- Only the companion may require privileged mode. Document the host risk prominently. This mode is suitable for trusted local projects. A dedicated daemon separates project resources but cannot safely contain hostile workloads.
- Mount the same member workspace at `/workspace` on both sides for Compose bind mounts. Keep member data, lesson files, API keys, SSH keys and seed mounts out of the companion. Avoid forwarding member secrets through Compose interpolation or build arguments. Explain how to provide project-specific environment values.
- Keep the member on `factory-net`. Connect it and the companion to a dedicated route network where the companion has alias `docker`. Keep the companion off the factory network and publish no outer host ports. A project publishing port 3000 inside the engine should be reachable at `http://docker:3000` from that member.

## Installer and evidence

Extend configuration, build resolution, member creation, network setup, manager map, prompts and operator documentation. Preflight name ownership and required images. Start the engine and wait for a bounded readiness probe before relying on it. Reconcile existing resources without disrupting other routes. Handle disablement and removed members. Phase 14 completes lifecycle and resource limits.

- While checking the final member image, fix the phase 12 preflight gap for custom images with or without Docker access. Verify that the actual entrypoint executable is `/usr/local/bin/docker-entrypoint.sh`. A probe with a shell override cannot detect a wrong startup command. Add regression tests rejecting `["/bin/echo", "/usr/local/bin/docker-entrypoint.sh"]` and an unrelated path sharing the basename before replacing any member.
- Use Docker client fixtures to verify arguments, mounts, labels, network aliases, socket-only access, readiness errors, idempotency, disabled members and two different QA routes.
- Supply an opt-in disposable Docker smoke test for a multi-service Compose project with a bind mount and HTTP request. Isolate names and clean up its own resources. Never exercise privileged workloads on a shared installation without explicit operator approval.
- Confirm ordinary members still start without a companion. Document the trust boundary and local test procedure.
