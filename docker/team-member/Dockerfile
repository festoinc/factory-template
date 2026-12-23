# syntax=docker/dockerfile:1
#
# Runtime profile build argument (defaults to the slim profile for standalone
# builds). The installer passes RUNTIME_IMAGE explicitly for each member profile.
# The compiler stage intentionally stays on slim and independent of the runtime
# profile.

ARG RUNTIME_IMAGE=node:24-bookworm-slim

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM ${RUNTIME_IMAGE} AS runtime
ARG INSTALL_DOCKER=0
ARG DOCKER_CLI_VERSION=27.5.1
ARG DOCKER_BUILDX_VERSION=0.19.0
ARG DOCKER_COMPOSE_VERSION=2.32.4
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        jq \
        ripgrep \
        git \
        openssh-client \
    && rm -rf /var/lib/apt/lists/*

# Docker client tooling is a separate optional layer. The installer sets
# INSTALL_DOCKER=1 only for images used by docker_access: isolated members so
# installations without Docker access do not download client binaries or require
# a supported client architecture. Access to a daemon remains disabled unless
# the administrator enables docker_access separately.
RUN set -eux; \
    if [ "${INSTALL_DOCKER}" != "1" ]; then \
        echo "Docker client tooling not installed (INSTALL_DOCKER=${INSTALL_DOCKER})"; \
        exit 0; \
    fi; \
    arch="$(dpkg --print-architecture)"; \
    case "${arch}" in \
        amd64) docker_arch=amd64; docker_static_arch=x86_64; compose_arch=x86_64 ;; \
        arm64) docker_arch=arm64; docker_static_arch=aarch64; compose_arch=aarch64 ;; \
        *) echo "unsupported architecture: ${arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://download.docker.com/linux/static/stable/${docker_static_arch}/docker-${DOCKER_CLI_VERSION}.tgz" -o /tmp/docker.tgz; \
    tar -xzf /tmp/docker.tgz -C /tmp; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    mkdir -p /usr/local/lib/docker/cli-plugins; \
    curl -fsSL "https://github.com/docker/buildx/releases/download/v${DOCKER_BUILDX_VERSION}/buildx-v${DOCKER_BUILDX_VERSION}.linux-${docker_arch}" -o /usr/local/lib/docker/cli-plugins/docker-buildx; \
    curl -fsSL "https://github.com/docker/compose/releases/download/v${DOCKER_COMPOSE_VERSION}/docker-compose-linux-${compose_arch}" -o /usr/local/lib/docker/cli-plugins/docker-compose; \
    chmod 0755 /usr/local/lib/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/docker-compose; \
    rm -rf /tmp/docker /tmp/docker.tgz; \
    docker --version; \
    docker buildx version; \
    docker compose version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Keep the default runtime lightweight: Chromium's Debian system dependencies
# are installed by the entrypoint only when PLAYWRIGHT=1. The entrypoint also
# installs them when it finds a preserved /data browser cache from another
# runtime profile, without re-downloading the cached browser.

COPY --from=build /app/dist ./dist

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
    && ln -sf /app/node_modules/.bin/pi /usr/local/bin/pi \
    && ln -sf /app/node_modules/.bin/playwright /usr/local/bin/playwright

RUN mkdir -p /workspace /data /seed /opt/no-git

ENV PORT=8080 \
    WORKSPACE=/workspace \
    DATA_DIR=/data \
    PI_CODING_AGENT_DIR=/data/pi-agent \
    NODE_PATH=/app/node_modules

WORKDIR /workspace
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/health" || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
