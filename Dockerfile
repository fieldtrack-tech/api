# Build context: repo root (docker build -f Dockerfile .)
#
# Three-stage build:
#   1. builder      — compiles TypeScript (full devDependencies available)
#   2. runtime-deps — installs production-only node_modules (no devDeps, no build tools)
#   3. production   — gcr.io/distroless/nodejs24-debian12:nonroot
#
# Security model:
#   • Stages 1–2 are ephemeral; only the final (production) image is deployed.
#   • Distroless contains only the Node.js 24 runtime binary + minimal glibc/libssl.
#     No shell, no package manager, no tar, no apt, no curl — the entire OS toolchain
#     CVE surface present in bookworm-slim is eliminated.
#   • :nonroot variant runs as uid 65532 (nobody) by default — no USER directive needed.
#   • HEALTHCHECK uses Node http (distroless has no curl). Equivalent to:
#       curl -fsS http://127.0.0.1:3000/health || exit 1
#     Use /health (liveness) only — not /ready (Redis/DB); deploy gate matches this.

# ---- Stage 1: Build --------------------------------------------------------
# Pinned to specific version to prevent supply chain attacks.
# Weekly review patches resolve the Node 24 linux/amd64 manifest.
FROM node:24-bookworm-slim@sha256:1e2a191da7ef812346099744c3eabe9206ad21fdde53e9c2f5d2eaa76aeb60e0 AS build-base

FROM build-base AS builder

WORKDIR /workspace

# Copy package manifests first for layer-cached dependency install.
COPY package.json package-lock.json ./

RUN npm ci

# Compile API.
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Stage 2: Production dependencies -------------------------------------
# Separate stage: installs --omit=dev so distroless never needs npm or a shell.
FROM build-base AS runtime-deps

WORKDIR /workspace

COPY package.json package-lock.json ./

RUN npm ci --omit=dev \
  && npm cache clean --force

# ---- Stage 2.5a: Distroless metadata alias --------------------------------
# Use the same runtime base for the package version check and final image.
FROM gcr.io/distroless/nodejs24-debian12:nonroot@sha256:6c75c6e4771c2ea5f02aaf991abdc77391acd3a580accd9d7b68651f12c60dc0 AS distroless-meta

# ---- Stage 2.5b: Security patches -----------------------------------------
# CVE-2026-45447: libssl3 Heap Use-After-Free in OpenSSL PKCS7_verify(); fixed in 3.0.20-1~deb12u2.
# Extract one authenticated Debian package with its own metadata, never a
# version-string substitution across the unrelated distroless package database.
FROM build-base AS security-patches
COPY --from=distroless-meta /var/lib/dpkg/status.d/libssl3 /tmp/base-libssl3
WORKDIR /tmp/patch
RUN set -eu; \
    base="$(awk '/^Version: / {print $2}' /tmp/base-libssl3)"; \
    test -n "$base"; \
    mkdir -p /overlay; \
    if dpkg --compare-versions "$base" lt '3.0.20-1~deb12u2'; then \
      apt-get update; \
      apt-get download libssl3:amd64; \
      deb="$(echo libssl3_*_amd64.deb)"; \
      version="$(dpkg-deb -f "$deb" Version)"; \
      dpkg --compare-versions "$version" ge '3.0.20-1~deb12u2'; \
      dpkg-deb -x "$deb" /overlay; \
      dpkg-deb -e "$deb" /tmp/control; \
      status=/overlay/var/lib/dpkg/status.d; \
      mkdir -p "$status"; \
      cp /tmp/control/control "$status/libssl3"; \
      cp /tmp/control/md5sums "$status/libssl3.md5sums"; \
      cd /overlay; md5sum -c /tmp/control/md5sums; \
    fi

# ---- Stage 3: Production (distroless) -------------------------------------
# gcr.io/distroless/nodejs24-debian12:nonroot contains only:
#   • Node.js 24 runtime binary (at /nodejs/bin/node)
#   • Minimal glibc + libssl from Debian 12
#   • No shell, no package manager, no OS utilities
# ENTRYPOINT is ["/nodejs/bin/node"]; CMD supplies the script path argument.
FROM distroless-meta AS production

WORKDIR /app

ENV NODE_ENV=production

# Package manifest — required for Node.js module resolution at runtime.
COPY package.json ./

# Production node_modules.
COPY --from=runtime-deps /workspace/node_modules ./node_modules

# Compiled application output.
COPY --from=builder /workspace/dist ./dist

# Healthcheck script — uses Node built-in http (curl not available in distroless).
COPY healthcheck.js ./healthcheck.js

COPY --from=security-patches /overlay/ /

EXPOSE 3000

# Exec-form required — distroless has no shell to expand shell-form commands.
# start-period must cover cold start (OTel, env, Fastify listen); interval allows
# timely transition starting → healthy once /health returns 200.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.js"]

CMD ["dist/server.js"]
