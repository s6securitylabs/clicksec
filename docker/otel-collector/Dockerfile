## base #############################################################################################
ARG OTEL_COLLECTOR_VERSION=0.167.0
ARG OTEL_COLLECTOR_CORE_VERSION=1.73.0

# Optional local proxy supplied with --build-context offline-go=PATH.
FROM scratch AS offline-go
COPY docker/offline-go/README.md /README.md

FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS supervisor
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
COPY docker/otel-collector/patch-dependencies.sh /patch-dependencies.sh
COPY packages/otel-collector/supervisor-patch/ /clicksec-supervisor/
COPY packages/otel-collector/standard-build-patch/ /clicksec-standard-build/
COPY packages/otel-collector/cmd/supervisor-config/main.go packages/otel-collector/cmd/supervisor-config/main_test.go /clicksec-supervisor-config/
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
    CGO_ENABLED=0 GOPROXY=off GOSUMDB=off GOTOOLCHAIN=local GOWORK=off GOENV=off GOFLAGS= go test -mod=readonly -v \
      /clicksec-supervisor-config/main.go /clicksec-supervisor-config/main_test.go \
      -args -clicksec-supervisor-source=/build/source/cmd/opampsupervisor -clicksec-require-supervisor-loader=true && \
    CGO_ENABLED=0 sh /run-go.sh go build -trimpath -ldflags="-s -w" -o /build/opampsupervisor-bin .

# Build the custom HyperDX collector binary using OCB (OpenTelemetry Collector Builder).
# This replaces the pre-built otel/opentelemetry-collector-contrib image so we can
# include custom receiver/processor components alongside the standard contrib ones.
# Note: Build context must be repo root (use: docker build -f docker/otel-collector/Dockerfile .)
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
COPY packages/otel-collector/queue-patch/ /build/queue-patch/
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
    CGO_ENABLED=0 sh /run-go.sh go -C /build/processor/corelogidentity test -mod=readonly -count=1 -v ./... && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-compilation && \
    sh /patch-dependencies.sh /build/output /run-go.sh collector \
      604c9eec219401525be55965bfe18288c9f903b6c6790353b1a0c174eee11c71 \
      61b926244fa57ec5c73d5df844c423f5730d9a059ac8d8b5649aff585759c16e && \
    CGO_ENABLED=0 sh /run-go.sh go run /clicksec-guard/install/main.go /clicksec-guard /build/output && \
    CGO_ENABLED=0 sh /run-go.sh go run /build/queue-patch/install/main.go /build/queue-patch \
      "$(sh /run-go.sh go env GOMODCACHE)/go.opentelemetry.io/collector/exporter/exporterhelper@v${OTEL_COLLECTOR_VERSION}" /build/exporterhelper && \
    CGO_ENABLED=0 sh /run-go.sh go -C /build/output mod edit \
      -replace=go.opentelemetry.io/collector/exporter/exporterhelper=/build/exporterhelper && \
    CGO_ENABLED=0 sh /run-go.sh go -C /build/exporterhelper test -mod=mod ./internal/queue/... ./internal/queuebatch/... && \
    CGO_ENABLED=0 sh /run-go.sh go run /build/fluentforward-patch/install.go \
      "$(sh /run-go.sh go env GOMODCACHE)/github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver@v${OTEL_COLLECTOR_VERSION}" /build/fluentforwardreceiver && \
    CGO_ENABLED=0 sh /run-go.sh go -C /build/output mod edit \
      -replace=github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver=/build/fluentforwardreceiver && \
    (cd /build/output && CGO_ENABLED=0 sh /run-go.sh go test -trimpath "-gcflags=${DATADOG_COMPILE_FLAGS}" ./...) && \
    sha256sum /build/output/go.mod /build/output/go.sum /build/exporterhelper/go.mod \
      /build/processor/corelogidentity/*.go /build/processor/corelogidentity/go.mod /build/processor/corelogidentity/go.sum \
      /build/exporterhelper/internal/queue/*.go /build/exporter/clickhouseexporter/factory.go \
      /build/fluentforwardreceiver/factory.go /build/exporter/clickhouseexporter/config.go /build/exporter/clickhouseexporter/clicksec_*.go > /build/durability-build-source.sha256 && \
    cat /build/durability-build-source.sha256 && \
    CGO_ENABLED=0 sh /run-go.sh ocb --config=builder-config.yaml --skip-generate --skip-get-modules --gcflags="${DATADOG_COMPILE_FLAGS}"

# Fixed supervisor configuration serializer; Go standard library only.
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS supervisor-config-builder
WORKDIR /build
COPY packages/otel-collector/cmd/supervisor-config/main.go packages/otel-collector/cmd/supervisor-config/main_test.go ./
RUN CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go test -v main.go main_test.go && \
    CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /supervisor-config main.go

# Build the Go migration tool with full TLS support for ClickHouse
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS migrate-builder
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
WORKDIR /build
COPY packages/otel-collector/ ./
RUN --mount=from=offline-go,target=/offline-go CGO_ENABLED=0 GOOS=linux sh /run-go.sh go build -mod=readonly -ldflags="-s -w" -o /migrate ./cmd/migrate

# The licence texts of all Go modules inside the finished programs.
FROM golang:1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS go-licenses
ARG OFFLINE_GO=0
COPY docker/offline-go/run.sh /run-go.sh
COPY licenses/collect-go.go /collect-go.go
COPY --from=supervisor /build/opampsupervisor-bin /programs/opampsupervisor
COPY --from=ocb-builder /build/output/otelcol-hyperdx /programs/otelcontribcol
COPY --from=supervisor-config-builder /supervisor-config /programs/supervisor-config
COPY --from=migrate-builder /migrate /programs/migrate
RUN --mount=from=offline-go,target=/offline-go \
    --mount=type=cache,target=/go/pkg/mod,id=ocb-gomod \
    sh /run-go.sh go run /collect-go.go /GO-MODULES.txt /programs/*

# From: https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/aa5c3aa4c7ec174361fcaf908de8eaca72263078/cmd/opampsupervisor/Dockerfile#L18
FROM alpine:3.23@sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659 AS base

ARG USER_UID=10001
ARG USER_GID=10001

# Install certs, create user/group, and make the writable data dir
# Require patched packages within the admitted Alpine 3.23 line. A stale base
# must not retain vulnerable libraries when only certificates are installed.
# These are security floors, not exact pins: Alpine's stable repositories
# publish only the newest build of each package, so an exact pin stops
# resolving as soon as a fix ships. --upgrade takes the newest published
# build; the build fails if the repository cannot meet a floor.
RUN apk add --no-cache --upgrade 'ca-certificates>=20261020-r0' \
  'busybox>=1.37.0-r34' 'busybox-binsh>=1.37.0-r34' 'ssl_client>=1.37.0-r34' \
  'libcrypto3>=3.5.9-r0' 'libssl3>=3.5.9-r0' 'musl>=1.2.5-r24' 'musl-utils>=1.2.5-r24' 'zlib>=1.3.2-r1' && \
  addgroup -S -g ${USER_GID} otel && \
  adduser  -S -u ${USER_UID} -G otel otel && \
  install -d -m 0700 -o ${USER_UID} -g ${USER_GID} /etc/otel/supervisor-data && \
  install -d -m 0755 -o ${USER_UID} -g ${USER_GID} /etc/otelcol-contrib && \
  install -d -m 0700 -o ${USER_UID} -g ${USER_GID} /var/lib/clicksec/queues/edge /var/lib/clicksec/queues/gateway

# Copy the fixed supervisor configuration serializer
COPY --from=supervisor-config-builder /supervisor-config /usr/local/bin/supervisor-config
COPY LICENSE NOTICE /licenses/clicksec/
COPY licenses/ /licenses/clicksec/licenses/
COPY --from=go-licenses /GO-MODULES.txt /licenses/clicksec/GO-MODULES.txt
COPY LICENSE /licenses/supervisor-config/LICENSE
COPY --from=supervisor-config-builder /usr/local/go/LICENSE /licenses/supervisor-config/Go-LICENSE
COPY packages/otel-collector/cmd/supervisor-config/NOTICE /licenses/supervisor-config/NOTICE
COPY --from=supervisor /build/source/LICENSE /licenses/opampsupervisor/LICENSE
COPY --from=supervisor /build/source/NOTICE /licenses/opampsupervisor/NOTICE

# Copy migrate binary (Go-based goose migration tool with full TLS support)
COPY --from=migrate-builder /migrate /usr/local/bin/migrate

USER ${USER_UID}:${USER_GID}

COPY --from=supervisor --chmod=755 /build/opampsupervisor-bin /opampsupervisor
COPY --from=ocb-builder --chmod=755 /build/output/otelcol-hyperdx /otelcontribcol
COPY --from=ocb-builder /build/durability-build-source.sha256 /licenses/opentelemetry-collector/durability-build-source.sha256

# Copy entrypoint and log tail wrapper scripts
COPY --chmod=755 docker/otel-collector/entrypoint.sh /entrypoint.sh
COPY --chmod=755 docker/otel-collector/log-tailer.sh /log-tailer.sh
COPY --chmod=755 docker/otel-collector/resolve-gateway-incarnation.sh /resolve-gateway-incarnation.sh
COPY --chmod=755 docker/otel-collector/validate-ingest-bind.sh /validate-ingest-bind.sh

## journald #########################################################################################
# The journald agent deliberately reuses the same OCB output and hash-locked
# dependency patching as the ClickSec gateway image. Operators consume a
# release-provided immutable image digest; this target is the release/proof
# build seam and requires the repository root as its build context.
FROM ubuntu:24.04@sha256:496754492fb28b4d3049432f2ca787449331e23fb14f0dd3fffea86bf5a93eb4 AS journald

ARG CLICKSEC_RELEASE_REVISION
ARG CLICKSEC_RELEASE_VERSION
# Where people find the source of this image. Empty unless the build names it.
ARG CLICKSEC_SOURCE_URL=

COPY --from=ocb-builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY deploy/linux-agent/ubuntu-snapshot.sources /etc/apt/sources.list.d/ubuntu.sources

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install \
      --no-install-recommends \
      --yes \
      systemd=255.4-1ubuntu8.17 \
    && rm -f /etc/machine-id \
    && rm -rf /var/lib/apt/lists/*

COPY --from=ocb-builder --chmod=0555 /build/output/otelcol-hyperdx /otelcol-contrib
COPY --chmod=0555 deploy/linux-agent/journald-entrypoint.sh /usr/local/bin/journald-entrypoint
COPY LICENSE NOTICE /licenses/clicksec/
COPY licenses/ /licenses/clicksec/licenses/
COPY --from=go-licenses /GO-MODULES.txt /licenses/clicksec/GO-MODULES.txt
COPY --from=supervisor /build/source/LICENSE /licenses/opentelemetry-collector/LICENSE
COPY --from=supervisor /build/source/NOTICE /licenses/opentelemetry-collector/NOTICE
COPY docs/clicksec/otel-collector-licenses.csv /licenses/opentelemetry-collector/otel-collector-licenses.csv
COPY --from=ocb-builder /usr/local/go/LICENSE /licenses/go/LICENSE
RUN sh /licenses/clicksec/licenses/describe-image.sh "$CLICKSEC_SOURCE_URL" "$CLICKSEC_RELEASE_REVISION" "$CLICKSEC_RELEASE_VERSION"

RUN test -s /licenses/clicksec/LICENSE \
    && test -s /licenses/clicksec/NOTICE \
    && test -s /licenses/clicksec/licenses/HyperDX-MIT.txt \
    && test -s /licenses/clicksec/licenses/Apache-2.0.txt \
    && test -s /licenses/opentelemetry-collector/LICENSE \
    && test -s /licenses/opentelemetry-collector/NOTICE \
    && test -s /licenses/opentelemetry-collector/otel-collector-licenses.csv \
    && test -s /licenses/go/LICENSE

LABEL org.opencontainers.image.vendor="ClickSec" \
  org.opencontainers.image.title="ClickSec journald Linux agent" \
  org.opencontainers.image.description="Opt-in journald-only Linux telemetry agent" \
  org.opencontainers.image.source="${CLICKSEC_SOURCE_URL}" \
  org.opencontainers.image.revision="${CLICKSEC_RELEASE_REVISION}" \
  org.opencontainers.image.version="${CLICKSEC_RELEASE_VERSION}" \
  org.opencontainers.image.licenses="NOASSERTION"

ENTRYPOINT ["/usr/local/bin/journald-entrypoint"]

## dev ##############################################################################################
FROM base AS dev

LABEL org.opencontainers.image.vendor="HyperDX" \
  org.opencontainers.image.title="HyperDX OTel Collector (Dev)" \
  org.opencontainers.image.description="OpenTelemetry Collector for HyperDX development" \
  org.opencontainers.image.source="https://github.com/hyperdxio/hyperdx" \
  org.opencontainers.image.licenses="AGPL-3.0-only"

COPY --chown=10001:10001 docker/otel-collector/config.yaml /etc/otelcol-contrib/config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.yaml /etc/otelcol-contrib/standalone-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.auth.yaml /etc/otelcol-contrib/standalone-auth-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.oidc.yaml /etc/otelcol-contrib/standalone-oidc-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.promql.yaml /etc/otelcol-contrib/standalone-promql-config.yaml
COPY --chown=10001:10001 docker/otel-collector/schema /etc/otel/schema

EXPOSE 4317 4318 13133

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q --spider http://localhost:13133/ || exit 1

ENTRYPOINT ["/entrypoint.sh", "/opampsupervisor"]

## prod #############################################################################################
FROM base AS prod

ARG CLICKSEC_RELEASE_REVISION
ARG CLICKSEC_RELEASE_VERSION
# Where people find the source of this image. Empty unless the build names it.
ARG CLICKSEC_SOURCE_URL=

LABEL org.opencontainers.image.vendor="ClickSec" \
  org.opencontainers.image.title="ClickSec OTel Collector" \
  org.opencontainers.image.description="OpenTelemetry Collector for ClickSec" \
  org.opencontainers.image.source="${CLICKSEC_SOURCE_URL}" \
  org.opencontainers.image.revision="${CLICKSEC_RELEASE_REVISION}" \
  org.opencontainers.image.version="${CLICKSEC_RELEASE_VERSION}" \
  org.opencontainers.image.licenses="AGPL-3.0-only"

USER root
RUN sh /licenses/clicksec/licenses/describe-image.sh "$CLICKSEC_SOURCE_URL" "$CLICKSEC_RELEASE_REVISION" "$CLICKSEC_RELEASE_VERSION"
USER 10001:10001

COPY --chown=10001:10001 docker/otel-collector/config.yaml /etc/otelcol-contrib/config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.yaml /etc/otelcol-contrib/standalone-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.auth.yaml /etc/otelcol-contrib/standalone-auth-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.oidc.yaml /etc/otelcol-contrib/standalone-oidc-config.yaml
COPY --chown=10001:10001 docker/otel-collector/config.standalone.promql.yaml /etc/otelcol-contrib/standalone-promql-config.yaml
COPY --chown=10001:10001 docker/otel-collector/schema /etc/otel/schema

EXPOSE 4317 4318 13133

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q --spider http://localhost:13133/ || exit 1

ENTRYPOINT ["/entrypoint.sh", "/opampsupervisor"]
