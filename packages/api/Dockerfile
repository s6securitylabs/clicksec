ARG OTEL_COLLECTOR_VERSION=0.167.0
ARG OTEL_COLLECTOR_CORE_VERSION=1.73.0
ARG NODE_VERSION=22.24.0

FROM scratch AS offline-go
COPY docker/offline-go/README.md /README.md

## verified age runtime ###########################################################################
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS age-runtime
ARG TARGETOS
ARG TARGETARCH
RUN apk add --no-cache ca-certificates curl
COPY ./docker/age/install.sh /build/
RUN TARGETOS="$TARGETOS" TARGETARCH="$TARGETARCH" sh /build/install.sh
COPY licenses/collect-go.go /collect-go.go
RUN go run /collect-go.go /out/opt/clicksec/licenses/age/GO-MODULES.txt \
      /out/opt/clicksec/bin/age /out/opt/clicksec/bin/age-keygen


## pinned preview Collector ########################################################################
FROM otel/opentelemetry-collector-builder:${OTEL_COLLECTOR_VERSION}@sha256:6c812601cdfc9abf8822da4636ed63f0b6b447d5d404ff889e865b86c2c0f691 AS preview-ocb-bin
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS preview-collector-builder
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
ARG OTEL_COLLECTOR_VERSION
ARG OTEL_COLLECTOR_CORE_VERSION
COPY --from=preview-ocb-bin /usr/local/bin/ocb /usr/local/bin/ocb
COPY docker/offline-go/run.sh /run-go.sh
COPY docker/otel-collector/patch-dependencies.sh /patch-dependencies.sh
WORKDIR /build
COPY packages/otel-collector/builder-config.yaml .
COPY packages/otel-collector/connector/ ./connector/
COPY packages/otel-collector/processor/corelogidentity/ ./processor/corelogidentity/
COPY packages/otel-collector/extension/clicksecguard/ /clicksec-guard/
RUN --mount=from=offline-go,target=/offline-go \
    --mount=type=cache,target=/go/pkg/mod,id=preview-ocb-gomod \
    --mount=type=cache,target=/root/.cache/go-build,id=preview-ocb-gobuild \
    sed -i "s/__OTEL_COLLECTOR_VERSION__/${OTEL_COLLECTOR_VERSION}/g; s/__OTEL_COLLECTOR_CORE_VERSION__/${OTEL_COLLECTOR_CORE_VERSION}/g" builder-config.yaml && \
    mkdir -p /build/exporter && \
    CGO_ENABLED=0 sh /run-go.sh go mod download github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter@v${OTEL_COLLECTOR_VERSION} && \
    cp -R "$(sh /run-go.sh go env GOMODCACHE)/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter@v${OTEL_COLLECTOR_VERSION}" /build/exporter/clickhouseexporter && \
    chmod -R u+w /build/exporter/clickhouseexporter && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-compilation && \
    sh /patch-dependencies.sh /build/output /run-go.sh collector \
      604c9eec219401525be55965bfe18288c9f903b6c6790353b1a0c174eee11c71 \
      61b926244fa57ec5c73d5df844c423f5730d9a059ac8d8b5649aff585759c16e && \
    CGO_ENABLED=0 sh /run-go.sh go run /clicksec-guard/install/main.go /clicksec-guard /build/output && \
    (cd /build/output && CGO_ENABLED=0 sh /run-go.sh go test -trimpath "-gcflags=${DATADOG_COMPILE_FLAGS}" ./...) && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-generate --skip-get-modules --gcflags="${DATADOG_COMPILE_FLAGS}"
COPY licenses/collect-go.go /collect-go.go
RUN --mount=from=offline-go,target=/offline-go \
    --mount=type=cache,target=/go/pkg/mod,id=preview-ocb-gomod \
    sh /run-go.sh go run /collect-go.go /GO-MODULES.txt /build/output/otelcol-hyperdx


## base #############################################################################################
FROM node:${NODE_VERSION}-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS base

WORKDIR /app

COPY .yarn ./.yarn
COPY docker/proxy-glob-matcher ./docker/proxy-glob-matcher
COPY .yarnrc.yml yarn.lock package.json nx.json .prettierrc .prettierignore ./tsconfig.base.json ./
# Only copy package.json for workspace resolution during yarn install;
# full source is copied in the build stages that need it.
COPY ./packages/common-utils/package.json ./packages/common-utils/package.json
COPY ./packages/api/jest.config.js ./packages/api/tsconfig.json ./packages/api/tsconfig.build.json ./packages/api/package.json ./packages/api/
COPY ./packages/api/bin ./packages/api/bin
# Use BuildKit cache mount to persist Yarn download cache across builds,
# so unchanged packages aren't re-downloaded even when yarn.lock changes.
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=yarn-cache,sharing=locked \
    yarn install --mode=skip-build


## dev #############################################################################################

FROM base AS dev

COPY ./packages/common-utils ./packages/common-utils
COPY --from=age-runtime /out/opt/clicksec /opt/clicksec
COPY --from=preview-collector-builder --chmod=0555 /build/output/otelcol-hyperdx /opt/clicksec/bin/otelcol-hyperdx
RUN install -d -m 0700 /var/lib/clicksec/keystore

EXPOSE 8000

ENTRYPOINT ["npx", "nx", "run", "@hyperdx/api:dev"]


## common-utils-builder ############################################################################
# Separate stage so common-utils build is cached independently of API source changes.

FROM base AS common-utils-builder

COPY ./packages/common-utils ./packages/common-utils
RUN yarn workspace @hyperdx/common-utils run build


## builder #########################################################################################

FROM base AS builder

# Copy pre-built common-utils from its dedicated build stage
COPY --from=common-utils-builder /app/packages/common-utils ./packages/common-utils

COPY ./packages/api/src ./packages/api/src
RUN yarn workspace @hyperdx/api run build
COPY ./licenses/collect-npm.mjs ./collect-npm.mjs
RUN node collect-npm.mjs /NPM-PACKAGES.txt - packages/api
RUN --mount=type=cache,target=/root/.yarn/berry/cache,id=yarn-cache,sharing=locked \
    rm -rf node_modules && yarn workspaces focus @hyperdx/api --production


## prod ############################################################################################

FROM node:${NODE_VERSION}-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS prod

ARG CODE_VERSION
ARG CLICKSEC_RELEASE_REVISION
ARG CLICKSEC_RELEASE_VERSION
# Where people find the source of this image. Empty unless the build names it.
ARG CLICKSEC_SOURCE_URL=

LABEL org.opencontainers.image.vendor="ClickSec" \
      org.opencontainers.image.title="ClickSec API" \
      org.opencontainers.image.description="ClickSec API and preview runner" \
      org.opencontainers.image.source="${CLICKSEC_SOURCE_URL}" \
      org.opencontainers.image.revision="${CLICKSEC_RELEASE_REVISION}" \
      org.opencontainers.image.version="${CLICKSEC_RELEASE_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

ENV CODE_VERSION=$CODE_VERSION
ENV OTEL_RESOURCE_ATTRIBUTES="service.version=$CODE_VERSION"
ENV NODE_ENV production

ARG PORT

ENV PORT=$PORT

EXPOSE ${PORT}

RUN install -d -m 0700 -o node -g node /var/lib/clicksec/keystore
COPY --from=age-runtime /out/opt/clicksec /opt/clicksec
COPY --from=preview-collector-builder --chmod=0555 /build/output/otelcol-hyperdx /opt/clicksec/bin/otelcol-hyperdx

# Patch runtime crypto libraries and remove package managers that are not needed
# by the isolated preview process. Versions are security floors: Alpine
# publishes only the newest build, so exact pins break when a fix ships.
RUN apk add --no-cache --upgrade \
      'libcrypto3>=3.5.9-r0' 'libssl3>=3.5.9-r0' 'flock>=2.42.3-r1' 'openssl>=3.5.9-r0' 'zlib>=1.3.2-r1' && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --chown=root:root docker/otel-collector/schema/ /etc/clicksec/schema/
COPY LICENSE NOTICE /licenses/clicksec/
COPY licenses/ /licenses/clicksec/licenses/
COPY --from=builder /NPM-PACKAGES.txt /licenses/clicksec/NPM-PACKAGES.txt
COPY --from=preview-collector-builder /GO-MODULES.txt /licenses/clicksec/GO-MODULES.txt
RUN sh /licenses/clicksec/licenses/describe-image.sh "$CLICKSEC_SOURCE_URL" "$CLICKSEC_RELEASE_REVISION" "$CLICKSEC_RELEASE_VERSION"
RUN chmod -R a-w /etc/clicksec/schema

USER node

WORKDIR /app

COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/packages/api/build ./packages/api/build
COPY --chown=node:node --from=builder /app/packages/api/bin ./packages/api/bin
COPY --chown=node:node --from=builder /app/packages/common-utils/dist ./packages/common-utils/dist

# Dependency fixtures have no place in the isolated production runner.
RUN rm -rf /app/node_modules/resolve/test

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "require('http').get('http://localhost:'+(process.env.PORT||8000)+'/health',r=>r.statusCode===200?process.exit(0):process.exit(1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["./packages/api/bin/hyperdx", "api"]
