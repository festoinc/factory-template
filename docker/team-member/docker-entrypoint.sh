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
mkdir -p "${DATA_DIR}" "${DATA_DIR}/pi-agent" "${DATA_DIR}/docs" "${WORKSPACE}"

AGENTS_PATH="${DATA_DIR}/pi-agent/AGENTS.md"

validate_readable_regular() {
  local label="$1"
  local file="$2"
  if [[ ! -e "${file}" ]]; then
    fail "${label} does not exist: ${file}"
  fi
  if [[ ! -f "${file}" ]]; then
    fail "${label} is not a regular file: ${file}"
  fi
  if [[ ! -r "${file}" ]] || ! head -c 0 "${file}" >/dev/null 2>&1; then
    fail "${label} is not readable: ${file}"
  fi
}

stage_document() {
  local label="$1"
  local seed_path="$2"
  local seed_set="$3"
  local target_path="$4"
  local target_set="$5"
  local canonical="$6"

  if [[ "${seed_set}" == "1" ]]; then
    validate_readable_regular "${label} seed file" "${seed_path}"
  fi

  if [[ ! -e "${canonical}" ]]; then
    if [[ "${seed_set}" == "1" ]]; then
      mkdir -p "$(dirname "${canonical}")"
      cp "${seed_path}" "${canonical}"
      chmod 0644 "${canonical}"
      log "Seeded ${label} copy at ${canonical} from ${seed_path}"
    elif [[ "${target_set}" == "1" && -f "${target_path}" && ! -L "${target_path}" ]]; then
      # Legacy standalone run with a directly mounted file and no seed env.
      validate_readable_regular "${label} file" "${target_path}"
      mkdir -p "$(dirname "${canonical}")"
      cp "${target_path}" "${canonical}"
      chmod 0644 "${canonical}"
      log "Seeded ${label} copy at ${canonical} from ${target_path}"
    fi
  else
    if [[ ! -f "${canonical}" || ! -r "${canonical}" ]]; then
      fail "${label} copy is not a readable regular file: ${canonical}"
    fi
    log "Preserved existing ${label} copy at ${canonical}"
  fi

  if [[ "${target_set}" == "1" ]]; then
    if [[ "${seed_set}" != "1" && -f "${target_path}" && ! -L "${target_path}" ]]; then
      # Keep legacy read-only file bind mounts working when no seed env is set.
      validate_readable_regular "${label} file" "${target_path}"
      return 0
    fi
    if [[ ! -e "${canonical}" ]]; then
      fail "${label} is not available: no seed file and ${target_path} is missing"
    fi
    mkdir -p "$(dirname "${target_path}")"
    ln -sfn "${canonical}" "${target_path}"
    validate_readable_regular "${label} path" "${target_path}"
  fi
}

PROJECT_SEED_SET=0
if [[ -n "${PROJECT_SEED_FILE:-}" ]]; then
  PROJECT_SEED_SET=1
fi
TASKS_GUIDE_SEED_SET=0
if [[ -n "${TASKS_GUIDE_SEED_FILE:-}" ]]; then
  TASKS_GUIDE_SEED_SET=1
fi
PROJECT_FILE_SET=0
if [[ -n "${PROJECT_FILE:-}" ]]; then
  PROJECT_FILE_SET=1
fi
TASKS_GUIDE_FILE_SET=0
if [[ -n "${TASKS_GUIDE_FILE:-}" ]]; then
  TASKS_GUIDE_FILE_SET=1
fi

stage_document "project description" \
  "${PROJECT_SEED_FILE:-}" "${PROJECT_SEED_SET}" \
  "${PROJECT_FILE:-}" "${PROJECT_FILE_SET}" \
  "${DATA_DIR}/docs/project.md"

stage_document "tasks guide" \
  "${TASKS_GUIDE_SEED_FILE:-}" "${TASKS_GUIDE_SEED_SET}" \
  "${TASKS_GUIDE_FILE:-}" "${TASKS_GUIDE_FILE_SET}" \
  "${DATA_DIR}/docs/how_to_work_with_tasks.md"

# Stage role instructions only on a fresh data volume; preserve API edits on restart.
if [[ -n "${INSTRUCTION_FILE:-}" ]]; then
  if [[ ! -f "${INSTRUCTION_FILE}" ]]; then
    fail "INSTRUCTION_FILE does not exist: ${INSTRUCTION_FILE}"
  fi
  if [[ ! -e "${AGENTS_PATH}" ]]; then
    cp "${INSTRUCTION_FILE}" "${AGENTS_PATH}"
    chmod 0644 "${AGENTS_PATH}"
    log "Staged instruction file into ${AGENTS_PATH}"
  else
    if [[ ! -f "${AGENTS_PATH}" || ! -r "${AGENTS_PATH}" ]]; then
      fail "Staged AGENTS.md is not a readable regular file: ${AGENTS_PATH}"
    fi
    log "Preserved existing ${AGENTS_PATH}"
  fi
fi

normalize_agents_pointers() {
  local tasks_line=""
  local project_line=""
  if [[ -n "${TASKS_GUIDE_FILE:-}" ]]; then
    tasks_line="Please read how to work with tasks here: ${TASKS_GUIDE_FILE}"
  fi
  if [[ -n "${PROJECT_FILE:-}" ]]; then
    project_line="Project details are available in ${PROJECT_FILE}"
  fi
  if [[ -z "${tasks_line}" && -z "${project_line}" ]]; then
    return 0
  fi

  local tmp trimmed
  tmp="$(mktemp "${AGENTS_PATH}.tmp.XXXXXX")"
  trimmed="${tmp}.trimmed"

  if [[ -f "${AGENTS_PATH}" ]]; then
    awk -v t="${tasks_line}" -v p="${project_line}" '
      {
        if (t != "" && $0 == t) next
        if (p != "" && $0 == p) next
        print
      }
    ' "${AGENTS_PATH}" > "${tmp}"
  else
    : > "${tmp}"
  fi

  awk '
    { lines[NR] = $0 }
    END {
      last = NR
      while (last > 0 && lines[last] == "") last--
      for (i = 1; i <= last; i++) print lines[i]
    }
  ' "${tmp}" > "${trimmed}"

  if [[ -s "${trimmed}" ]]; then
    if [[ -n "${tasks_line}" && -n "${project_line}" ]]; then
      printf '\n%s\n\n%s\n' "${tasks_line}" "${project_line}" >> "${trimmed}"
    elif [[ -n "${tasks_line}" ]]; then
      printf '\n%s\n' "${tasks_line}" >> "${trimmed}"
    else
      printf '\n%s\n' "${project_line}" >> "${trimmed}"
    fi
  else
    if [[ -n "${tasks_line}" && -n "${project_line}" ]]; then
      printf '%s\n\n%s\n' "${tasks_line}" "${project_line}" > "${trimmed}"
    elif [[ -n "${tasks_line}" ]]; then
      printf '%s\n' "${tasks_line}" > "${trimmed}"
    else
      printf '%s\n' "${project_line}" > "${trimmed}"
    fi
  fi

  mv "${trimmed}" "${AGENTS_PATH}"
  rm -f "${tmp}"
}

# Always normalize the pointer block idempotently (task-guide line first,
# project line last, blank line between them, no duplicates).
if [[ "${PROJECT_FILE_SET}" == "1" || "${TASKS_GUIDE_FILE_SET}" == "1" ]]; then
  normalize_agents_pointers
  if [[ "${TASKS_GUIDE_FILE_SET}" == "1" ]]; then
    log "Normalized task guide pointer in ${AGENTS_PATH} (${TASKS_GUIDE_FILE})"
  fi
  if [[ "${PROJECT_FILE_SET}" == "1" ]]; then
    log "Normalized project description pointer in ${AGENTS_PATH} (${PROJECT_FILE})"
  fi
fi

if [[ -f "${AGENTS_PATH}" ]]; then
  chmod 0644 "${AGENTS_PATH}"
fi

# 3. Git setup.
SSH_DIR="${DATA_DIR}/ssh"
KEY_PATH="${SSH_DIR}/id_key"
KEY_MARKER="${SSH_DIR}/.factory-key.sha256"
KEY_ARCHIVE_DIR="${SSH_DIR}/factory-key-archive"
KNOWN_HOSTS="${SSH_DIR}/known_hosts"

key_digest() {
  sha256sum "$1" | awk '{print $1}'
}

factory_key_is_current() {
  [[ -f "${KEY_PATH}" && -f "${KEY_MARKER}" ]] || return 1
  local marked current
  marked="$(tr -d '[:space:]' < "${KEY_MARKER}" 2>/dev/null || true)"
  current="$(key_digest "${KEY_PATH}" 2>/dev/null || true)"
  [[ -n "${marked}" && "${marked}" == "${current}" ]]
}

archive_existing_key() {
  [[ -f "${KEY_PATH}" ]] || return 0
  mkdir -p "${KEY_ARCHIVE_DIR}"
  chmod 0700 "${KEY_ARCHIVE_DIR}"
  local archived
  archived="$(mktemp -p "${KEY_ARCHIVE_DIR}" "id_key.XXXXXX")"
  mv -f "${KEY_PATH}" "${archived}"
  chmod 0600 "${archived}"
  rm -f "${KEY_MARKER}"
  log "Archived previous factory SSH key to ${archived}"
}

if [[ "${GIT_ACCESS}" == "0" ]]; then
  if factory_key_is_current; then
    archive_existing_key
  fi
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
else
  # Remove a previous GIT_ACCESS=0 shim if this container filesystem is reused.
  if [[ -L /usr/local/bin/git ]] && [[ "$(readlink /usr/local/bin/git 2>/dev/null || true)" == "/opt/no-git/git" ]]; then
    rm -f /usr/local/bin/git
  fi

  mkdir -p "${SSH_DIR}"
  chmod 0700 "${SSH_DIR}"
  KEY_ACTIVE=0

  if [[ -n "${GIT_SSH_KEY_FILE:-}" ]]; then
    if [[ ! -f "${GIT_SSH_KEY_FILE}" ]]; then
      fail "GIT_SSH_KEY_FILE does not exist: ${GIT_SSH_KEY_FILE}"
    fi
    if [[ -f "${KEY_PATH}" ]]; then
      archive_existing_key
    fi
    install -m 0600 "${GIT_SSH_KEY_FILE}" "${KEY_PATH}"
    mkdir -p "${KEY_ARCHIVE_DIR}"
    chmod 0700 "${KEY_ARCHIVE_DIR}"
    key_digest "${KEY_PATH}" > "${KEY_MARKER}"
    chmod 0600 "${KEY_MARKER}"
    KEY_ACTIVE=1
    log "Installed SSH key from GIT_SSH_KEY_FILE"
  elif [[ -n "${GIT_SSH_KEY:-}" ]]; then
    if [[ -f "${KEY_PATH}" ]]; then
      archive_existing_key
    fi
    if [[ "${GIT_SSH_KEY}" == -----BEGIN* ]]; then
      printf '%s\n' "${GIT_SSH_KEY}" > "${KEY_PATH}"
    else
      if ! printf '%s' "${GIT_SSH_KEY}" | base64 -d > "${KEY_PATH}" 2>/dev/null; then
        rm -f "${KEY_PATH}"
        fail "GIT_SSH_KEY is neither raw PEM nor valid base64"
      fi
    fi
    chmod 0600 "${KEY_PATH}"
    mkdir -p "${KEY_ARCHIVE_DIR}"
    chmod 0700 "${KEY_ARCHIVE_DIR}"
    key_digest "${KEY_PATH}" > "${KEY_MARKER}"
    chmod 0600 "${KEY_MARKER}"
    KEY_ACTIVE=1
    log "Installed SSH key from GIT_SSH_KEY"
  else
    if factory_key_is_current; then
      log "No SSH key configured in this run; archiving stale factory-managed key so it cannot be reused"
      archive_existing_key
    elif [[ -f "${KEY_PATH}" ]]; then
      warn "Existing SSH key at ${KEY_PATH} is not managed by this run; preserving the file but not using it automatically"
    fi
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
  if [[ "${KEY_ACTIVE:-0}" == "1" && -f "${KEY_PATH}" ]]; then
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
fi

# 4. Playwright runtime installation, cached under /data.
if [[ "${PLAYWRIGHT}" == "1" ]]; then
  export PLAYWRIGHT_BROWSERS_PATH="${DATA_DIR}/playwright"
  PLAYWRIGHT_DEPS_MARKER="/etc/team-member/playwright-deps.ready"
  mkdir -p "${PLAYWRIGHT_BROWSERS_PATH}"
  if [[ ! -f "${PLAYWRIGHT_BROWSERS_PATH}/.ready" ]]; then
    log "Installing Playwright Chromium into ${PLAYWRIGHT_BROWSERS_PATH}"
    if [[ -f "${PLAYWRIGHT_DEPS_MARKER}" ]]; then
      install_playwright_cmd=(npx --no-install playwright install chromium)
    else
      install_playwright_cmd=(npx --no-install playwright install --with-deps chromium)
    fi
    if (cd /app && "${install_playwright_cmd[@]}"); then
      touch "${PLAYWRIGHT_BROWSERS_PATH}/.ready"
      mkdir -p "$(dirname "${PLAYWRIGHT_DEPS_MARKER}")" 2>/dev/null || true
      touch "${PLAYWRIGHT_DEPS_MARKER}" 2>/dev/null || true
      log "Playwright Chromium installation complete"
    else
      warn "Playwright Chromium installation failed; continuing with playwright_ready=false"
    fi
  else
    log "Playwright Chromium cache is already ready at ${PLAYWRIGHT_BROWSERS_PATH}"
    # The current image may not carry the library marker yet (for example after
    # a profile change); ensure them once even when the browser cache is preserved.
    if [[ ! -f "${PLAYWRIGHT_DEPS_MARKER}" ]]; then
      log "Ensuring Playwright system libraries for this image"
      if (cd /app && npx --no-install playwright install-deps chromium); then
        mkdir -p "$(dirname "${PLAYWRIGHT_DEPS_MARKER}")" 2>/dev/null || true
        touch "${PLAYWRIGHT_DEPS_MARKER}" 2>/dev/null || true
        log "Playwright system libraries ready"
      else
        warn "Playwright system library installation failed; continuing with cached browser"
      fi
    fi
  fi
else
  unset PLAYWRIGHT_BROWSERS_PATH || true
fi

export PI_CODING_AGENT_DIR="${DATA_DIR}/pi-agent"

# 5. Start the Node server (it migrates SQLite and recovers running tasks).
exec node /app/dist/server.js
