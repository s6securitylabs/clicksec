# Reference deployment smoke tests

Bats suite for the ClickSec reference profile: `docker-compose.yml` plus
`docker-compose.reference.yml` under the dedicated compose project
`clicksec-reference`.

## Prerequisites

- Docker and Compose v2
- [Bats](https://github.com/bats-core/bats-core)
- curl (>= 7.75)
- jq
- clickhouse-client
- A resolved repo-root `.env` (`docker compose -f docker-compose.yml config -q`
  must succeed)

This suite must not run concurrently with `smoke-tests/otel-collector` or a
dev stack that holds the fixed collector ports (4317/4318/13133/8888/24225)
or the app/API ports from `.env`. ClickHouse assertions use localhost:29000
specifically to avoid the otel-collector suite's :9000.

## Running

```bash
cd smoke-tests/reference-deployment
bats .
```

A single file:

```bash
bats ingestion-path.bats
```

The first run builds the monorepo `app` and collector images (`prod`
targets) and can take several minutes.

## Preview profile

`pipeline-preview.bats` and `pipeline-processing.bats` need the opt-in
preview runner. Supply a runner credential (32–256 characters of
`[A-Za-z0-9_-]`, mode 0400, owned by UID 1000) and enable the profile:

```bash
COMPOSE_PROFILES=preview CLICKSEC_PREVIEW_RUNNER_AUTH_FILE=/path/to/token \
  bats pipeline-preview.bats pipeline-processing.bats
```

Without a running runner those tests skip and say so; a skip is not
evidence that preview works.

`pipeline-syslog.bats` ends with an unmocked browser search of the stream
it ingests, driven through `packages/app/tests/e2e/reference/` on the
reference app. It needs Playwright's Chromium
(`cd packages/app && yarn playwright install chromium`) and skips, saying
why, without it. `edge-signal-transit.bats` creates an enabled managed edge
pipeline with OTLP and host-metrics sources and proves logs, traces and
metrics reach the gateway's typed tables. `pipeline-syslog.bats` owns the single
published syslog port (5514) and leaves its tracer pipeline enabled, so
start from `down --volumes` before rerunning it.

## Two-stage bootstrap

`POST /register/password` creates the first team with
`collectorAuthenticationEnforced: true`. After that the OpAMP remote
config attaches `bearertokenauth/hyperdx` (empty scheme, raw token) to
the gateway OTLP receiver.

1. `docker compose up -d --build`, wait for `GET /health` 200.
2. Register `smoke@reference.clicksec.test` (password satisfies
   passwordSchema). HTTP 409 falls back to `POST /login/password`.
3. `GET /team` (session cookie) for `.apiKey`.
4. Recreate `app` and `otel-collector-edge` with `HYPERDX_API_KEY` and
   `EDGE_INGESTION_API_KEY` set to that key. The gateway is not restarted
   during this handoff; its next OpAMP apply delivers the tokenized receiver.
5. Wait for `hyperdx.opamp.remote_config_applications` with
   `status=APPLIED` in `default.otel_metrics_sum`.
6. Recreate both collectors so their new instance IDs first-contact the now
   live exporter. `opamp-status.bats` then requires the unchanged,
   temporality-correct APPLIED aggregate `>= 2`.

The final recreate is test readiness, not a claim that an unaided boot yields
two APPLIED transitions. The transition metric is not agent-scoped.

The apiKey lives only in the suite process environment. The cookie jar
is a `mktemp` directory removed at teardown.

## SKIP_CLEANUP

```bash
SKIP_CLEANUP=1 bats ingestion-path.bats
```

Leaves the `clicksec-reference` stack running. Tear it down with:

```bash
docker compose -f "$(git rev-parse --show-toplevel)/docker-compose.yml" \
  -f "$(git rev-parse --show-toplevel)/docker-compose.reference.yml" \
  --profile firehose \
  down --volumes --remove-orphans
```

Named volumes must be removed so the next run gets a fresh MongoDB.
The suite does not use `.volumes/`.
