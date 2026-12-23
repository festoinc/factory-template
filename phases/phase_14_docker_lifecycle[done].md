# Phase 14 — Resource limits and task cleanup

**Status** — Done in `eec30cd`. Live verification of privileged Docker-in-Docker workloads remains outstanding.

Phase 13 gives each enabled member a private engine. The worker runs one task at a time. Use that boundary to keep abandoned Compose projects from consuming resources or contaminating the next result.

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
```

## Responsibilities

1. Support optional positive CPU and memory limits independently for the member and engine. Reject invalid or unknown fields and engine limits on disabled members. Apply the corresponding Docker flags and include them in reconciliation. Describe how to verify enforcement for nested workloads on the target host.
2. In `docker/team-member/src/worker.ts` and the task execution environment, assign a valid unique Compose project name per task. Ensure shell commands inherit the name and private socket. Check engine readiness and clean abandoned workloads before accepting new work.
3. Handle success, failure, cancellation, shutdown and crash recovery. Collect bounded, redacted failure diagnostics before removal. Remove task containers, temporary volumes and networks within the member's dedicated engine. Include standalone runs and overridden Compose names. Preserve workspace, member state, images and build cache. Never issue host-wide prune commands. Fail closed if the dedicated engine cannot be positively identified or cleanup fails.
4. Coordinate graceful stopping and deletion in `stop.sh`, `delete.sh` and installer reconciliation. Stop workers before engines. Retain engine cache on stop. Delete only owned engine resources on factory deletion. Clean up obsolete networks and sockets on disablement or route removal. Keep unrelated Docker resources intact.

## Integration checks from phase 13

- Keep Docker client downloads and their architecture requirements out of the default installation when no member needs Docker. Prefer a separate client layer for enabled members. Account for teams using the same profile with different access settings. Verify the enabled image has working Docker, Compose and Buildx commands before replacing running members. Keep the opt-in smoke test and operator instructions consistent with the final image selection.
- Give each Docker readiness subprocess a timeout within the remaining deadline. The current loop checks time only after a synchronous command returns. Cover a hung probe and repair missing route network attachments when a previous connection attempt was interrupted.
- Keep factory credentials out of the environment inherited by task shell commands for Docker-enabled members, including provider, API, Git key and review variables. Compose can substitute shell variables automatically. Test the effective shell environment while preserving the member server's own credentials and Git functionality.
- Give the daemon a route-specific identity that the worker can verify on the expected Unix socket before cleanup. Outer container labels alone are invisible to the inner Docker client. Remove anonymous volumes owned by disposable smoke clients when cleaning up.

## Acceptance

- Unit tests cover configuration, Docker flags, cleanup order, task outcomes, startup recovery, missing engine, timeouts and disabled mode. Check shell syntax and exercise lifecycle scripts using disposable fixtures.
- Extend the opt-in Docker smoke test or document a repeatable isolated verification of limits, cancellation, stale resources and cache reuse. Two consecutive tasks must be able to publish the same application port without collisions.
- Surface cleanup errors clearly. Preserve task cancellation semantics, lesson review and document behavior. Document cache retention and diagnostics.
