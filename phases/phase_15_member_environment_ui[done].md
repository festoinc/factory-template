# Phase 15 — Member environments in the dashboard

**Status** — Done in `eec30cd`.

After phases 11–14, show operators which environment each member uses and whether a QA stack is running. Keep YAML as the configuration source. Extend the existing Members page and its authenticated data path.

## User experience

| Field | Example |
| --- | --- |
| Image profile | Debian Full |
| Docker | Isolated · Ready |
| Running containers | 5 |
| Workload memory | 3.2 GiB / 8 GiB |
| Workload CPU | 1.4 / 4 CPUs |
| Actions | View containers, View logs |

Keep Git, Playwright, current task and member health visible. Distinguish disabled, starting, ready, unavailable and stale states. Use compact details on smaller screens. Show unknown usage explicitly and label aggregate workload metrics accurately. Omit limits when unspecified.

## Implementation

1. Carry nonsecret profile, capability and limit fields through the generated snapshot, server validation and UI types. Support older snapshots and members. Keep credentials, Dockerfile contents and host paths private.
2. Obtain live status from a bounded read-only member API behind the existing authenticated UI proxy. Collect container names, status, counts and resource usage only for that member's dedicated engine. Avoid slowing down existing health checks. Use timeouts, an appropriate refresh interval and on-demand details.
3. Provide a read-only container list and bounded, redacted log tails for a validated container ID on the selected member. Treat logs as untrusted text. Exclude raw inspect data, environment variables and arbitrary shell or Docker commands. Never expose Docker sockets to the dashboard. Explain that project logs may contain sensitive application data.
4. Follow existing UI layout, loading, keyboard and error handling patterns. Update the operator guide.

## Acceptance

- Test old snapshots, mixed profiles, disabled and unreachable engines, zero containers, malformed IDs, wrong-route lookups, timeouts, authentication and log limits. Verify known secrets and unsafe markup stay out of rendered output.
- Build and test both member and UI packages. Exercise the Members view with fixtures at desktop and mobile widths. A failed Docker query must leave member health, tasks, documents and lessons usable.
- Document which values are static configuration and which refresh live. Image editing, workload controls and VM support remain outside this phase.
