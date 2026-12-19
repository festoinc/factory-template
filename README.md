# Local Agent Factory

Phase 1 provides the team-member container image under `docker/team-member/`.
Phase 3 adds the idempotent local installer.

## Install

Requirements: Docker (daemon reachable), Node.js >= 20, npm.

```bash
cp .env.example .env
cp global_config.example.yaml global_config.yaml
# edit .env, global_config.yaml, and the referenced instruction files
./install.sh
```

`install.sh` validates `.env` and `global_config.yaml`, builds `team-member:local`
locally from `docker/team-member`, reconciles one `factory-<route>` container per
member and `factory-nginx` on `factory-net`, regenerates `members-map.yaml` and
`.factory/nginx/members.conf` atomically, then verifies health and Bearer-token
pass-through through nginx at `http://127.0.0.1:9000`.

- `.env` must define non-empty `PROVIDER_API_KEY` and `MEMBER_API_TOKEN`.
- `global_config.yaml` requires global `provider` and at least one member.
  Member keys are route names matching `^[a-z0-9][a-z0-9-]*$`; `nginx` is reserved
  because it collides with the gateway container name.
- Supported member keys: `model`, `instruction_file`, `playwright`,
  `git_access`, `git_repo`, `git_ssh_key`, `git_ssh_key_file`.
  Unknown/extra top-level or member keys are rejected (typos fail fast).
- Relative paths (`instruction_file`, and `git_ssh_key_file` when not absolute)
  resolve against the repo root; instruction and key files must be regular files.
- Member runtime data lives under `.factory/members/<route>/{workspace,data}` and
  is preserved across reruns and container recreation. Existing unchanged
  containers are left running; changed config/image/instruction content recreates
  only the affected member, and members removed from the config have their stale
  managed container removed while their data directories are kept.
- An authenticated call uses `Authorization: Bearer $MEMBER_API_TOKEN` from
  `.env` (the installer never prints the token or provider key).

Install validation and reconciliation are idempotent. `stop.sh` and `delete.sh`
are later phases and are not part of this install script.
