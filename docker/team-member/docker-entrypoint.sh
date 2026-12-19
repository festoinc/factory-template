#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${DATA_DIR:-/data}"
WORKSPACE="${WORKSPACE:-/workspace}"
PLAYWRIGHT="${PLAYWRIGHT:-0}"
GIT_ACCESS="${GIT_ACCESS:-0}"

log() {
  printf '[team-member] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

warn() {
  printf '[team-member] %s WARN %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

fail() {
  printf '[team-member] %s ERROR %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
  exit 1
}

case "${PLAYWRIGHT}" in
  0|1) ;;
  *) fail "PLAYWRIGHT must be \"0\" or \"1\" (got ${PLAYWRIGHT})" ;;
esac

case "${GIT_ACCESS}" in
  0|1) ;;
  *) fail "GIT_ACCESS must be \"0\" or \"1\" (got ${GIT_ACCESS})" ;;
esac

# 1. Ensure persistent and workspace directories exist.
mkdir -p "${DATA_DIR}" "${DATA_DIR}/pi-agent" "${WORKSPACE}"

# 2. Stage role instructions into the member's own agent directory.
AGENTS_PATH="${DATA_DIR}/pi-agent/AGENTS.md"

if [[ -n "${PROJECT_FILE:-}" ]]; then
  if [[ ! -e "${PROJECT_FILE}" ]]; then
    fail "PROJECT_FILE does not exist: ${PROJECT_FILE}"
  fi
  if [[ ! -f "${PROJECT_FILE}" ]]; then
    fail "PROJECT_FILE is not a regular file: ${PROJECT_FILE}"
  fi
  if [[ ! -r "${PROJECT_FILE}" ]] || ! head -c 0 "${PROJECT_FILE}" >/dev/null 2>&1; then
    fail "PROJECT_FILE is not readable: ${PROJECT_FILE}"
  fi
fi

if [[ -n "${TASKS_GUIDE_FILE:-}" ]]; then
  if [[ ! -e "${TASKS_GUIDE_FILE}" ]]; then
    fail "TASKS_GUIDE_FILE does not exist: ${TASKS_GUIDE_FILE}"
  fi
  if [[ ! -f "${TASKS_GUIDE_FILE}" ]]; then
    fail "TASKS_GUIDE_FILE is not a regular file: ${TASKS_GUIDE_FILE}"
  fi
  if [[ ! -r "${TASKS_GUIDE_FILE}" ]] || ! head -c 0 "${TASKS_GUIDE_FILE}" >/dev/null 2>&1; then
    fail "TASKS_GUIDE_FILE is not readable: ${TASKS_GUIDE_FILE}"
  fi
fi

if [[ -n "${INSTRUCTION_FILE:-}" ]]; then
  if [[ ! -f "${INSTRUCTION_FILE}" ]]; then
    fail "INSTRUCTION_FILE does not exist: ${INSTRUCTION_FILE}"
  fi
  cp "${INSTRUCTION_FILE}" "${AGENTS_PATH}"
  chmod 0644 "${AGENTS_PATH}"
  log "Staged instruction file into ${AGENTS_PATH}"
fi

append_pointer_line() {
  local pointer_line="$1"
  if [[ -f "${AGENTS_PATH}" ]] && grep -Fqx -- "${pointer_line}" "${AGENTS_PATH}" 2>/dev/null; then
    return 0
  fi
  if [[ -f "${AGENTS_PATH}" && -s "${AGENTS_PATH}" ]]; then
    if [[ "$(tail -c 1 "${AGENTS_PATH}" | wc -l | tr -d ' ')" == "0" ]]; then
      printf '\n' >> "${AGENTS_PATH}"
    fi
    printf '\n%s\n' "${pointer_line}" >> "${AGENTS_PATH}"
  else
    printf '%s\n' "${pointer_line}" > "${AGENTS_PATH}"
  fi
}

# Append pointer lines to the staged AGENTS.md (never embed the referenced file
# contents). Role file is freshly staged each start, so lines are not duplicated.
# Order: task guide pointer first, project description pointer last.
if [[ -n "${TASKS_GUIDE_FILE:-}" ]]; then
  append_pointer_line "Please read how to work with tasks here: ${TASKS_GUIDE_FILE}"
  log "Appended task guide pointer to ${AGENTS_PATH} (${TASKS_GUIDE_FILE})"
fi

if [[ -n "${PROJECT_FILE:-}" ]]; then
  append_pointer_line "Project details are available in ${PROJECT_FILE}"
  log "Appended project description pointer to ${AGENTS_PATH} (${PROJECT_FILE})"
fi

if [[ -f "${AGENTS_PATH}" ]]; then
  chmod 0644 "${AGENTS_PATH}"
fi

# 3. Git setup.
if [[ "${GIT_ACCESS}" == "1" ]]; then
  # Remove a previous GIT_ACCESS=0 shim if this container filesystem is reused.
  if [[ -L /usr/local/bin/git ]] && [[ "$(readlink /usr/local/bin/git 2>/dev/null || true)" == "/opt/no-git/git" ]]; then
    rm -f /usr/local/bin/git
  fi

  SSH_DIR="${DATA_DIR}/ssh"
  KEY_PATH="${SSH_DIR}/id_key"
  KNOWN_HOSTS="${SSH_DIR}/known_hosts"
  mkdir -p "${SSH_DIR}"
  chmod 0700 "${SSH_DIR}"

  if [[ -n "${GIT_SSH_KEY_FILE:-}" ]]; then
    if [[ ! -f "${GIT_SSH_KEY_FILE}" ]]; then
      fail "GIT_SSH_KEY_FILE does not exist: ${GIT_SSH_KEY_FILE}"
    fi
    install -m 0600 "${GIT_SSH_KEY_FILE}" "${KEY_PATH}"
    log "Installed SSH key from GIT_SSH_KEY_FILE"
  elif [[ -n "${GIT_SSH_KEY:-}" ]]; then
    if [[ "${GIT_SSH_KEY}" == -----BEGIN* ]]; then
      printf '%s\n' "${GIT_SSH_KEY}" > "${KEY_PATH}"
    else
      if ! printf '%s' "${GIT_SSH_KEY}" | base64 -d > "${KEY_PATH}" 2>/dev/null; then
        rm -f "${KEY_PATH}"
        fail "GIT_SSH_KEY is neither raw PEM nor valid base64"
      fi
    fi
    chmod 0600 "${KEY_PATH}"
    log "Installed SSH key from GIT_SSH_KEY"
  fi

  touch "${KNOWN_HOSTS}"
  chmod 0644 "${KNOWN_HOSTS}"
  if command -v ssh-keyscan >/dev/null 2>&1; then
    tmp_hosts="$(mktemp)"
    if command -v timeout >/dev/null 2>&1; then
      timeout 12 ssh-keyscan -T 5 github.com gitlab.com bitbucket.org > "${tmp_hosts}" 2>/dev/null || true
    else
      ssh-keyscan -T 5 github.com gitlab.com bitbucket.org > "${tmp_hosts}" 2>/dev/null || true
    fi
    if [[ -s "${tmp_hosts}" ]]; then
      cat "${tmp_hosts}" >> "${KNOWN_HOSTS}"
      sort -u "${KNOWN_HOSTS}" -o "${KNOWN_HOSTS}"
    else
      warn "ssh-keyscan did not return host keys; continuing with existing known_hosts"
    fi
    rm -f "${tmp_hosts}"
  else
    warn "ssh-keyscan not available; continuing with existing known_hosts"
  fi

  git config --global --add safe.directory "${WORKSPACE}"
  if ! git config --global --get user.name >/dev/null 2>&1; then
    git config --global user.name "team-member"
  fi
  if ! git config --global --get user.email >/dev/null 2>&1; then
    git config --global user.email "team-member@localhost"
  fi

  ssh_opts="-o IdentitiesOnly=yes -o UserKnownHostsFile=${KNOWN_HOSTS} -o StrictHostKeyChecking=accept-new"
  if [[ -f "${KEY_PATH}" ]]; then
    ssh_opts="${ssh_opts} -i ${KEY_PATH}"
  fi
  export GIT_SSH_COMMAND="ssh ${ssh_opts}"
  git config --global core.sshCommand "${GIT_SSH_COMMAND}"

  if [[ -n "${GIT_REPO:-}" ]]; then
    if [[ -d "${WORKSPACE}" ]] && [[ -z "$(ls -A "${WORKSPACE}")" ]]; then
      log "Cloning GIT_REPO into empty workspace"
      git clone "${GIT_REPO}" "${WORKSPACE}"
    else
      log "Workspace is not empty; skipping GIT_REPO clone"
    fi
  fi
else
  if [[ -n "${GIT_REPO:-}" ]]; then
    warn "GIT_REPO is ignored because GIT_ACCESS=0"
  fi
  if [[ -n "${GIT_SSH_KEY:-}" || -n "${GIT_SSH_KEY_FILE:-}" ]]; then
    warn "GIT_SSH_KEY/GIT_SSH_KEY_FILE are ignored because GIT_ACCESS=0"
  fi
  SHIM_DIR="/opt/no-git"
  mkdir -p "${SHIM_DIR}"
  cat > "${SHIM_DIR}/git" <<'EOF'
#!/usr/bin/env bash
echo "git access is disabled (GIT_ACCESS=0)" >&2
exit 126
EOF
  chmod 0755 "${SHIM_DIR}/git"
  export PATH="${SHIM_DIR}:${PATH}"
  # Keep the shim visible to processes started later with docker exec as well.
  mkdir -p /usr/local/bin
  ln -sf "${SHIM_DIR}/git" /usr/local/bin/git
  log "Git access disabled; installed git PATH shim"
fi

# 4. Playwright runtime installation, cached under /data.
if [[ "${PLAYWRIGHT}" == "1" ]]; then
  export PLAYWRIGHT_BROWSERS_PATH="${DATA_DIR}/playwright"
  mkdir -p "${PLAYWRIGHT_BROWSERS_PATH}"
  if [[ ! -f "${PLAYWRIGHT_BROWSERS_PATH}/.ready" ]]; then
    log "Installing Playwright Chromium into ${PLAYWRIGHT_BROWSERS_PATH}"
    if (cd /app && npx --no-install playwright install --with-deps chromium); then
      touch "${PLAYWRIGHT_BROWSERS_PATH}/.ready"
      log "Playwright Chromium installation complete"
    else
      warn "Playwright Chromium installation failed; continuing with playwright_ready=false"
    fi
  else
    log "Playwright Chromium cache is already ready at ${PLAYWRIGHT_BROWSERS_PATH}"
  fi
else
  unset PLAYWRIGHT_BROWSERS_PATH || true
fi

export PI_CODING_AGENT_DIR="${DATA_DIR}/pi-agent"

# 5. Start the Node server (it migrates SQLite and recovers running tasks).
exec node /app/dist/server.js
