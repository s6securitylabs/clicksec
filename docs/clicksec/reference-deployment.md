# ClickSec reference deployment

A boot-verify-teardown profile of the full HyperDX/ClickStack stack built
from this monorepo (DEPLOY-01). It is a reference/dev profile, not a
hardened production profile.

## Boot

From the repository root. The first command makes a private settings file with
passwords and keys of its own; without them the services stop and say so.

```bash
python3 scripts/deploy/make_settings.py
docker compose \
  --env-file ~/.local/share/clicksec-eval/evaluation.env \
  -f docker-compose.yml \
  -f docker-compose.reference.yml \
  -p clicksec-reference \
  up -d --build
```

The override sets `name: clicksec-reference` so it cannot clobber the
base `hdx-oss` project. State lives in named volumes (`ref_db_data`,
`ref_ch_data`, `ref_ch_logs`, `ref_rustfs_data`), not `.volumes/`.

Tear down with:

```bash
docker compose \
  --env-file ~/.local/share/clicksec-eval/evaluation.env \
  -f docker-compose.yml \
  -f docker-compose.reference.yml \
  --profile firehose \
  -p clicksec-reference \
  down --volumes --remove-orphans
```

`--profile firehose` is required on `down`. Without it, profile
containers can be left running.

## Services

Default profile: `db` (MongoDB), `ch-server` (ClickHouse), `app`
(API + UI + OpAMP in one process — `packages/api/src/server.ts`),
`otel-collector` (gateway), `otel-collector-edge` (edge), `rustfs`
(single-node S3).

The two collectors use the same image from
`docker/otel-collector/Dockerfile` (`prod` target). The edge role is
config only: `CUSTOM_OTELCOL_CONFIG_FILE` mounts
`docker/otel-collector/edge.config.yaml`, which adds receiver
`otlp/edge` on `:4319` and pipeline `logs/edge-forward`. That name
must stay off the OpAMP-owned keys in
`packages/api/src/opamp/controllers/opampController.ts` (`traces`,
`metrics`, `logs/in`, `logs/out-default`, `logs/out-rrweb`,
`metrics/promql`).

The reference override publishes gateway `4317`/`4318` on
`CLICKSEC_INGEST_HOST_IP`, which defaults to `127.0.0.1`. Set it to one exact
guest LAN or Tailscale address for remote agents. The selected value is also
passed into an executable container startup guard; empty, native wildcard and
IPv4-mapped wildcard binds are rejected before schema migration or Collector
startup. Exact mapped addresses remain valid. Gateway health, diagnostics, edge
`:4319` and ClickHouse native `:29000` remain localhost-bound. See the
[`deploy/linux-agent`](../../deploy/linux-agent/README.md) bundle for the
supported Linux host path and firewall boundary.

The application can opt into Keycloak-compatible browser OIDC without changing
the ingestion credential boundary. See [Keycloak OIDC login](keycloak-oidc.md)
for the confidential-client settings, exact callback and first-user binding.

## Bootstrap

A fresh MongoDB has no team, so the gateway remote config does not
attach `otlp/hyperdx` until `POST /register/password` creates one
(`packages/api/src/routers/api/root.ts`). That path sets
`collectorAuthenticationEnforced: true`. The smoke suite then fetches
`.apiKey` from `GET /team` and recreates `app` and
`otel-collector-edge` with `HYPERDX_API_KEY` and
`EDGE_INGESTION_API_KEY`. The gateway is not restarted during that handoff;
its next OpAMP apply delivers `bearertokenauth/hyperdx` (empty scheme, raw
token). After the first APPLIED row reaches ClickHouse, test setup recreates
both collectors so their new instance IDs first-contact an exporter known to
be live. This is a readiness step for the conservative APPLIED aggregate
`>= 2`; an unaided boot is not claimed to meet that threshold.

## Profiles

- **Small/default:** RustFS single-node (`rustfs/rustfs:1.0.0-rc.1`).
  Distributed mode is Under Testing and locked out. The only Phase 2
  S3 traffic is the authenticated smoke in
  `smoke-tests/reference-deployment/rustfs.bats`.
- **`--profile firehose`:** Kafka (`apache/kafka:4.3.1`), Lakekeeper
  (`quay.io/lakekeeper/catalog:v0.13.1`), and Postgres
  (`postgres:17.11-alpine`) start healthy. No topics, no sink, no
  data delivered to Kafka/Iceberg until Phase 8. The trigger is
  archive-delivery independence, not volume. Flink is the escalation
  path and is not present.

## Smoke suite

```bash
cd smoke-tests/reference-deployment
bats .
```

Do not run concurrently with `smoke-tests/otel-collector` or a dev
slot that holds the same host ports. Helpers are sourced from
`smoke-tests/otel-collector/test_helpers/`, not forked.

Digest-pinned Collector image rollout and rollback for this reference profile
is documented in
[`collector-image-upgrades.md`](./collector-image-upgrades.md). That actuator
is limited to the two allowlisted reference Compose collector services; it is
not a production or generic orchestration layer.

## Security posture

- Reference/dev only. Not a production cutover profile.
- `packages/otel-collector/cmd/supervisor-config/main.go` serializes the
  supervisor configuration. TLS verification defaults to enabled; the explicit
  `OPAMP_TLS_INSECURE_SKIP_VERIFY=true` operator option disables verification.
- Collector auth is enforced after registration: the team `apiKey` is
  the ingestion token on the gateway OTLP receiver.
- No password or key has a default in the Compose files. See
  [Passwords and keys](../operations.md#passwords-and-keys).
- `POST /v1/opamp` is unauthenticated and delivers all-teams config
  per heartbeat. That inherited gap is owned by Phase 4 / FLEET-03.
  This profile does not add consumers of `getAllTeams` and does not
  widen it.
- MongoDB (`db`) is control-plane metadata only. Telemetry goes to
  ClickHouse.

## Non-claims

- No lake delivery and no Parquet export (Phase 8; D-06).
- No fleet UI and no durable agent store (Phases 4/6).
- No branding work (Phase 3).
- No production or cutover.

Pins: `docs/clicksec/dependency-inventory.md`.
