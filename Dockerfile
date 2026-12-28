# Use the same pinned linux/amd64 Node and libc for native dependencies and production.
FROM node:24-alpine3.25@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70 AS build-base
WORKDIR /workspace
COPY package.json package-lock.json ./

FROM build-base AS builder
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM build-base AS runtime-deps
RUN npm ci --omit=dev --no-audit --no-fund

# Install signed packages into an empty root. Keep os-release and APK's actual
# installed database for the image scan, without copying apk or BusyBox.
FROM build-base AS runtime-root
RUN set -eu; \
    mkdir -p /runtime/etc/apk /runtime/tmp; \
    cp -R /etc/apk/keys /etc/apk/repositories /runtime/etc/apk/; \
    apk --root /runtime --initdb --no-cache --no-scripts add \
      alpine-release libstdc++ ca-certificates-bundle tzdata; \
    chmod 1777 /runtime/tmp; \
    echo 'nonroot:x:65532:65532:nonroot:/tmp:/sbin/nologin' > /runtime/etc/passwd; \
    echo 'nonroot:x:65532:' > /runtime/etc/group

FROM scratch AS production
COPY --from=runtime-root /runtime/ /
COPY --from=build-base /usr/local/bin/node /nodejs/bin/node
WORKDIR /app
ENV NODE_ENV=production PATH=/nodejs/bin
COPY package.json healthcheck.js ./
COPY --from=runtime-deps /workspace/node_modules ./node_modules
COPY --from=builder /workspace/dist ./dist

USER 65532:65532
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.js"]
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["dist/server.js"]
