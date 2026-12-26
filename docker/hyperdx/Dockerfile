# Starts several services in a single container
# For production build:
# - API (Node)
# - App (Frontend)
# For all-in-one build:
# - Clickhouse
# - Mongo
# - Otel Collector (otelcol)

# The all-in-one image copies /usr/lib from the Node image into the ClickHouse
# image, so both must be on the same Alpine release (3.24).
ARG NODE_VERSION=22.24.0
ARG CLICKHOUSE_VERSION=26.5
ARG OTEL_COLLECTOR_VERSION=0.167.0
ARG OTEL_COLLECTOR_CORE_VERSION=1.73.0

# verified age runtime ###########################################################################
# Optional local proxy supplied with --build-context offline-go=PATH.
FROM scratch AS offline-go
COPY docker/offline-go/README.md /README.md

FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS age-runtime
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
ARG TARGETOS
ARG TARGETARCH
RUN apk add --no-cache ca-certificates curl
COPY docker/age/install.sh /build/
RUN --mount=from=offline-go,target=/offline-go \
    TARGETOS="$TARGETOS" TARGETARCH="$TARGETARCH" sh /run-go.sh sh /build/install.sh
COPY licenses/collect-go.go /collect-go.go
RUN --mount=from=offline-go,target=/offline-go \
    sh /run-go.sh go run /collect-go.go /out/opt/clicksec/licenses/age/GO-MODULES.txt \
      /out/opt/clicksec/bin/age /out/opt/clicksec/bin/age-keygen

# base #############################################################################################
# == Otel Collector Image ==
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS otel_collector_opampsupervisor_base
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
COPY docker/otel-collector/patch-dependencies.sh /patch-dependencies.sh
COPY packages/otel-collector/supervisor-patch/ /clicksec-supervisor/
COPY packages/otel-collector/standard-build-patch/ /clicksec-standard-build/
ADD --checksum=sha256:a08271cbbcef26a40ffce14ca52fcfa382260bb12e1d1086ba73b0e049ded8d6 https://github.com/open-telemetry/opentelemetry-collector-contrib/archive/12e6ffebc669eb1ff62351328dc39b0fd1816791.tar.gz /tmp/opentelemetry-collector-contrib.tar.gz
RUN adduser -D -u 10001 builder && \
    mkdir -p /build/source && \
    tar -xzf /tmp/opentelemetry-collector-contrib.tar.gz -C /build/source --strip-components=1 && \
    chown -R 10001:10001 /build
USER 10001:10001
ENV GOPATH=/home/builder/go
WORKDIR /build/source/cmd/opampsupervisor
RUN --mount=from=offline-go,target=/offline-go \
    --mount=type=cache,target=/home/builder/go/pkg,id=supervisor-gopkg,uid=10001,gid=10001 \
    --mount=type=cache,target=/home/builder/.cache/go-build,id=supervisor-gobuild,uid=10001,gid=10001 \
    sh /patch-dependencies.sh /build/source/cmd/opampsupervisor /run-go.sh supervisor \
      324d7ceec147ae0c9236a262467feb908d82822d129cd30afdcbed738f5f8a21 \
      670d76bb13f5e327ae33aa91d820ec1f2b14ae23dffb1f651cfba627477bdb69 && \
    CGO_ENABLED=0 sh /run-go.sh go run /clicksec-supervisor/install/main.go /clicksec-supervisor /build/source/cmd/opampsupervisor && \
    CGO_ENABLED=0 sh /run-go.sh go run /clicksec-standard-build/install-supervisor-tests.go /build/source/cmd/opampsupervisor && \
    CGO_ENABLED=0 sh /run-go.sh go test ./... && \
    CGO_ENABLED=0 sh /run-go.sh go build -trimpath -ldflags="-s -w" -o /build/opampsupervisor-bin .

# Build the custom HyperDX collector binary using OCB (OpenTelemetry Collector Builder).
# This replaces the pre-built otel/opentelemetry-collector-contrib image so we can
# include custom receiver/processor components alongside the standard contrib ones.
# Note: The official OCB image may ship an older Go than the contrib modules require,
# so we copy the ocb binary into a golang base with a newer toolchain.
FROM otel/opentelemetry-collector-builder:${OTEL_COLLECTOR_VERSION}@sha256:6c812601cdfc9abf8822da4636ed63f0b6b447d5d404ff889e865b86c2c0f691 AS ocb-bin
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS ocb-builder
# The Go compiler needs more than 4.5 GB for one package that the Datadog parts
# use (datadogV2, about 8,500 files). Without debug data it needs much less. The
# finished program has no debug data anyway (-s -w), and a crash still prints
# function names and line numbers. Remove this when that package compiles in
# normal memory, or when we no longer include the Datadog parts.
ARG DATADOG_COMPILE_FLAGS=github.com/DataDog/datadog-api-client-go/v2/api/datadogV2=-dwarf=false
# Empty means Go's own defaults. On a small machine, pass for example GOFLAGS=-p=1,
# GOMAXPROCS=1, GOGC=25 and GOMEMLIMIT=3000MiB. They slow the build down but do not
# change the program.
ARG GOFLAGS=
ARG GOMAXPROCS=
ARG GOGC=
ARG GOMEMLIMIT=
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
COPY docker/otel-collector/patch-dependencies.sh /patch-dependencies.sh
ARG OTEL_COLLECTOR_VERSION
ARG OTEL_COLLECTOR_CORE_VERSION
COPY --from=ocb-bin /usr/local/bin/ocb /usr/local/bin/ocb
WORKDIR /build
COPY packages/otel-collector/builder-config.yaml .
COPY packages/otel-collector/connector/ ./connector/
COPY packages/otel-collector/processor/corelogidentity/ ./processor/corelogidentity/
COPY packages/otel-collector/extension/clicksecguard/ /clicksec-guard/
COPY packages/otel-collector/standard-exporter-patch/ /build/standard-exporter-patch/
COPY packages/otel-collector/fluentforward-patch/ /build/fluentforward-patch/
RUN --mount=from=offline-go,target=/offline-go \
    --mount=type=cache,target=/go/pkg/mod,id=ocb-gomod \
    --mount=type=cache,target=/root/.cache/go-build,id=ocb-gobuild \
    sed -i "s/__OTEL_COLLECTOR_VERSION__/${OTEL_COLLECTOR_VERSION}/g; s/__OTEL_COLLECTOR_CORE_VERSION__/${OTEL_COLLECTOR_CORE_VERSION}/g" builder-config.yaml && \
    mkdir -p /build/exporter && \
    CGO_ENABLED=0 sh /run-go.sh go mod download github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter@v${OTEL_COLLECTOR_VERSION} && \
    cp -R "$(sh /run-go.sh go env GOMODCACHE)/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter@v${OTEL_COLLECTOR_VERSION}" /build/exporter/clickhouseexporter && \
    chmod -R u+w /build/exporter/clickhouseexporter && \
    CGO_ENABLED=0 sh /run-go.sh go run /build/standard-exporter-patch/install.go \
      "$(sh /run-go.sh go env GOMODCACHE)/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter@v${OTEL_COLLECTOR_VERSION}" /build/exporter/clickhouseexporter && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-compilation && \
    sh /patch-dependencies.sh /build/output /run-go.sh collector \
      604c9eec219401525be55965bfe18288c9f903b6c6790353b1a0c174eee11c71 \
      61b926244fa57ec5c73d5df844c423f5730d9a059ac8d8b5649aff585759c16e && \
    CGO_ENABLED=0 sh /run-go.sh go run /clicksec-guard/install/main.go /clicksec-guard /build/output && \
    CGO_ENABLED=0 sh /run-go.sh go run /build/fluentforward-patch/install.go \
      "$(sh /run-go.sh go env GOMODCACHE)/github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver@v${OTEL_COLLECTOR_VERSION}" /build/fluentforwardreceiver && \
    CGO_ENABLED=0 sh /run-go.sh go -C /build/output mod edit \
      -replace=github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver=/build/fluentforwardreceiver && \
    (cd /build/output && CGO_ENABLED=0 sh /run-go.sh go test -trimpath "-gcflags=${DATADOG_COMPILE_FLAGS}" ./...) && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-generate --skip-get-modules --gcflags="${DATADOG_COMPILE_FLAGS}"

# Fixed supervisor configuration serializer; Go standard library only.
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS supervisor-config-builder
WORKDIR /build
COPY packages/otel-collector/cmd/supervisor-config/main.go ./main.go
RUN CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /supervisor-config main.go

# Build the Go migration tool with full TLS support for ClickHouse
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS migrate-builder
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
WORKDIR /build
COPY packages/otel-collector/ ./
RUN --mount=from=offline-go,target=/offline-go CGO_ENABLED=0 GOOS=linux sh /run-go.sh go build -mod=readonly -ldflags="-s -w" -o /migrate ./cmd/migrate

FROM node:${NODE_VERSION}-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS node_base

WORKDIR /app

COPY .yarn ./.yarn
COPY docker/proxy-glob-matcher ./docker/proxy-glob-matcher
COPY .yarnrc.yml yarn.lock package.json nx.json .prettierrc .prettierignore ./tsconfig.base.json ./
# Only copy package.json for workspace resolution during yarn install;
# full source is copied in the build stages that need it.
COPY ./packages/common-utils/package.json ./packages/common-utils/package.json
COPY ./packages/api/jest.config.js ./packages/api/tsconfig.json ./packages/api/tsconfig.build.json ./packages/api/package.json ./packages/api/
COPY ./packages/app/jest.config.js ./packages/app/tsconfig.json ./packages/app/tsconfig.build.json ./packages/app/package.json ./packages/app/next.config.mjs ./packages/app/mdx.d.ts ./packages/app/css.d.ts ./packages/app/eslint.config.mjs ./packages/app/

# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat

# Use BuildKit cache mount to persist Yarn download cache across builds,
# so unchanged packages aren't re-downloaded even when yarn.lock changes.
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=yarn-cache,sharing=locked \
    yarn install --mode=skip-build


## common-utils builder ############################################################################
# Separate stage so common-utils build is cached independently of API/App source changes.
FROM node_base AS common-utils-builder

COPY ./packages/common-utils ./packages/common-utils
RUN yarn workspace @hyperdx/common-utils run build


## API/APP Builder Image ##########################################################################
FROM node_base AS builder

WORKDIR /app

# Copy pre-built common-utils from its dedicated build stage
COPY --from=common-utils-builder /app/packages/common-utils ./packages/common-utils

COPY --from=api ./src ./packages/api/src
COPY --from=api ./bin ./packages/api/bin
COPY --from=app ./src ./packages/app/src
COPY --from=app ./pages ./packages/app/pages
COPY --from=app ./public ./packages/app/public
COPY --from=app ./styles ./packages/app/styles
COPY --from=app ./types ./packages/app/types
# next.config.mjs copies the repo-root CHANGELOG.md into public/ so the in-app
# changelog viewer can fetch it; the build fails loudly if it is missing (see
# next.config.mjs). WORKDIR is /app, and next.config resolves it as
# /app/packages/app/../../CHANGELOG.md.
COPY ./CHANGELOG.md ./CHANGELOG.md

ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT_STANDALONE=true
ENV NEXT_PUBLIC_IS_LOCAL_MODE=false
# Public deployment metadata only: ARG/ENV values are image-visible, so this
# brand-specific build parameter must never carry secrets.
ARG NEXT_PUBLIC_THEME
ENV NEXT_PUBLIC_THEME=${NEXT_PUBLIC_THEME}
RUN yarn workspace @hyperdx/api run build && \
    yarn workspace @hyperdx/app run build
COPY ./licenses/collect-npm.mjs ./collect-npm.mjs
RUN node collect-npm.mjs /NPM-PACKAGES.txt packages/app/.next/standalone packages/api packages/app
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=yarn-cache,sharing=locked \
    rm -rf node_modules packages/common-utils/node_modules && \
    mkdir packages/common-utils/node_modules && \
    yarn workspaces focus @hyperdx/api --production


# prod ############################################################################################
FROM node:${NODE_VERSION}-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS prod

ARG CODE_VERSION
ARG NEXT_PUBLIC_THEME
ARG CLICKSEC_RELEASE_REVISION
ARG CLICKSEC_RELEASE_VERSION
# Where people find the source of this image. Empty unless the build names it.
ARG CLICKSEC_SOURCE_URL=

LABEL org.opencontainers.image.vendor="ClickSec" \
      org.opencontainers.image.title="ClickSec" \
      org.opencontainers.image.description="ClickSec application and API" \
      org.opencontainers.image.source="${CLICKSEC_SOURCE_URL}" \
      org.opencontainers.image.revision="${CLICKSEC_RELEASE_REVISION}" \
      org.opencontainers.image.version="${CLICKSEC_RELEASE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

ENV CODE_VERSION=$CODE_VERSION
ENV OTEL_RESOURCE_ATTRIBUTES="service.version=$CODE_VERSION"
ENV NODE_ENV=production
# Explicit build pin used to reject a contradictory runtime brand. An empty
# value means this image was not brand-pinned and retains legacy behavior.
ENV NEXT_BUILD_THEME=${NEXT_PUBLIC_THEME}
# The page offers its users the source of this version (AGPL, section 13).
ENV NEXT_PUBLIC_CLICKSEC_SOURCE_URL=${CLICKSEC_SOURCE_URL}
ENV NEXT_PUBLIC_CLICKSEC_REVISION=${CLICKSEC_RELEASE_REVISION}

RUN install -d -m 0700 -o node -g node /var/lib/clicksec/keystore
COPY --from=age-runtime /out/opt/clicksec /opt/clicksec

# Patch runtime crypto libraries and remove package managers that are not needed
# after the production dependency tree has been assembled. Versions are
# security floors: Alpine publishes only the newest build, so exact pins break
# when a fix ships.
RUN apk add --no-cache --upgrade \
      'libcrypto3>=3.5.9-r0' 'libssl3>=3.5.9-r0' 'flock>=2.42.3-r1' 'openssl>=3.5.9-r0' 'zlib>=1.3.2-r1' \
      'busybox>=1.37.0-r35' 'busybox-binsh>=1.37.0-r35' 'ssl_client>=1.37.0-r35' 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --chown=root:root docker/otel-collector/schema/ /etc/clicksec/schema/
RUN chmod -R a-w /etc/clicksec/schema

COPY LICENSE NOTICE /licenses/clicksec/
COPY licenses/ /licenses/clicksec/licenses/
COPY --from=builder /NPM-PACKAGES.txt /licenses/clicksec/NPM-PACKAGES.txt
RUN sh /licenses/clicksec/licenses/describe-image.sh "$CLICKSEC_SOURCE_URL" "$CLICKSEC_RELEASE_REVISION" "$CLICKSEC_RELEASE_VERSION"

USER node

# Set up API and App
WORKDIR /app
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/packages/api/build ./packages/api/build
COPY --chown=node:node --from=builder /app/packages/api/bin ./packages/api/bin
COPY --chown=node:node --from=builder /app/packages/common-utils/dist ./packages/common-utils/dist
COPY --chown=node:node --from=builder /app/packages/common-utils/node_modules ./packages/common-utils/node_modules
COPY --chown=node:node --from=builder /app/packages/app/.next/standalone ./packages/app
COPY --chown=node:node --from=builder /app/packages/app/.next/static ./packages/app/packages/app/.next/static
COPY --chown=node:node --from=builder /app/packages/app/public ./packages/app/packages/app/public

# Next's standalone trace can retain build-only workspace tools and dependency
# fixtures. The compiled application does not invoke them at runtime.
RUN rm -rf /app/packages/app/node_modules/@esbuild \
    /app/packages/app/node_modules/esbuild \
    /app/node_modules/resolve/test

# Set up start scripts
COPY --chown=node:node --from=hyperdx ./refresh-env.js /etc/local/refresh-env.js
COPY --chown=node:node --from=hyperdx ./entry.prod.sh /etc/local/entry.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "require('http').get('http://localhost:'+(process.env.HYPERDX_API_PORT||8000)+'/health',r=>r.statusCode===200?process.exit(0):process.exit(1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["sh", "/etc/local/entry.sh"]

# all-in-one base ############################################################################################
FROM clickhouse/clickhouse-server:${CLICKHOUSE_VERSION}-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f AS all-in-one-base

ARG CODE_VERSION
ARG USER_UID=10001
ARG USER_GID=10001

ENV CODE_VERSION=$CODE_VERSION
ENV OTEL_RESOURCE_ATTRIBUTES="service.version=$CODE_VERSION"
# Copy from otel collector bases
COPY --from=ocb-builder --chmod=755 /build/output/otelcol-hyperdx /otelcontribcol
COPY --from=otel_collector_opampsupervisor_base --chmod=755 /build/opampsupervisor-bin /usr/local/bin/opampsupervisor

# Copy Node.js runtime from node base
COPY --from=node_base --link /usr/local/bin /usr/local/bin
COPY --from=node_base --link /usr/local/lib /usr/local/lib
COPY --from=node_base /usr/lib /usr/lib
COPY --from=node_base /usr/local/include /usr/local/include

# Set up Clickhouse
COPY --from=clickhouse ./local/*.xml /etc/clickhouse-server
COPY --from=hyperdx ./clickhouseConfig.xml /etc/clickhouse-server/config.xml

# Set up Otel Collector
COPY --from=otel-collector ./config.yaml /etc/otelcol-contrib/config.yaml
COPY --from=otel-collector ./schema /etc/otel/schema

# Copy otel-collector entrypoint script
COPY --from=otel-collector --chmod=755 ./entrypoint.sh /otel-entrypoint.sh
COPY --from=otel-collector --chmod=755 ./resolve-gateway-incarnation.sh /resolve-gateway-incarnation.sh
COPY --from=otel-collector --chmod=755 ./validate-ingest-bind.sh /validate-ingest-bind.sh

# Copy the fixed supervisor configuration serializer
COPY --from=supervisor-config-builder /supervisor-config /usr/local/bin/supervisor-config
COPY LICENSE NOTICE /licenses/clicksec/
COPY licenses/ /licenses/clicksec/licenses/
COPY LICENSE /licenses/supervisor-config/LICENSE
COPY --from=supervisor-config-builder /usr/local/go/LICENSE /licenses/supervisor-config/Go-LICENSE
COPY packages/otel-collector/cmd/supervisor-config/NOTICE /licenses/supervisor-config/NOTICE
COPY --from=otel_collector_opampsupervisor_base /build/source/LICENSE /licenses/opampsupervisor/LICENSE
COPY --from=otel_collector_opampsupervisor_base /build/source/NOTICE /licenses/opampsupervisor/NOTICE

# Copy migrate binary (Go-based goose migration tool with full TLS support)
COPY --from=migrate-builder /migrate /usr/local/bin/migrate
COPY --from=age-runtime /out/opt/clicksec /opt/clicksec

# Install MongoDB and other dependencies (consolidated into a single RUN command)
RUN echo 'http://dl-cdn.alpinelinux.org/alpine/v3.9/main' >> /etc/apk/repositories && \
  echo 'http://dl-cdn.alpinelinux.org/alpine/v3.9/community' >> /etc/apk/repositories && \
  apk update && \
  apk add --no-cache mongodb yaml-cpp=0.6.2-r2 ca-certificates 'openssl>=3.5.9-r0' && \
  apk add --no-cache --upgrade curl busybox && \
  addgroup -S -g ${USER_GID} otel && \
  adduser  -S -u ${USER_UID} -G otel otel && \
  mkdir -p /data/db && \
  install -d -m 0700 -o ${USER_UID} -g ${USER_GID} /var/lib/clicksec/keystore && \
  install -d -m 0700 -o ${USER_UID} -g ${USER_GID} /etc/otel/supervisor-data && \
  rm -rf /var/cache/apk/* && \
  rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production

# Set up App
COPY --from=prod /app /app
COPY --from=prod /etc/clicksec/schema /etc/clicksec/schema
COPY --from=prod /licenses/clicksec/NPM-PACKAGES.txt /licenses/clicksec/NPM-PACKAGES.txt
COPY --from=prod /usr/bin/flock /usr/bin/flock
COPY --from=hyperdx ./refresh-env.js /etc/local/refresh-env.js
COPY --from=hyperdx ./entry.local.base.sh /etc/local/entry.base.sh

# Copy VEX exception files for Docker Scout vulnerability suppression
# Reference via: docker scout cves --vex-location /etc/vex/ <image>
COPY .vex/*.vex.json /etc/vex/

WORKDIR /app

# Add hosts entry in entrypoint script instead of here

# Expose ports
EXPOSE 8080 4317 4318 13133 8123 9000

# all-in-one no auth ############################################################################################
FROM all-in-one-base AS all-in-one-noauth

LABEL org.opencontainers.image.vendor="HyperDX" \
      org.opencontainers.image.title="HyperDX All-in-One (No Auth)" \
      org.opencontainers.image.description="HyperDX all-in-one image with ClickHouse, MongoDB, and OTel Collector (no authentication)" \
      org.opencontainers.image.source="https://github.com/hyperdxio/hyperdx" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

COPY --from=hyperdx ./entry.local.noauth.sh /etc/local/entry.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -f http://localhost:8080/api/health || exit 1

ENTRYPOINT ["sh", "/etc/local/entry.sh"]

# all-in-one with auth ############################################################################################
FROM all-in-one-base AS all-in-one-auth

LABEL org.opencontainers.image.vendor="HyperDX" \
      org.opencontainers.image.title="HyperDX All-in-One (With Auth)" \
      org.opencontainers.image.description="HyperDX all-in-one image with ClickHouse, MongoDB, and OTel Collector (with authentication)" \
      org.opencontainers.image.source="https://github.com/hyperdxio/hyperdx" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

COPY --from=hyperdx ./entry.local.auth.sh /etc/local/entry.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -f http://localhost:8080/api/health || exit 1

ENTRYPOINT ["sh", "/etc/local/entry.sh"]
