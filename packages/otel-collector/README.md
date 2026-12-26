# HyperDX OTel Collector

Custom-built OpenTelemetry Collector for HyperDX, compiled via
[OCB (OpenTelemetry Collector Builder)](https://github.com/open-telemetry/opentelemetry-collector/tree/main/cmd/builder).
This replaces the pre-built `otel/opentelemetry-collector-contrib` image with a
binary that includes the components HyperDX needs plus commonly-used core and
contrib components, and any custom receivers/processors added in this package.

## Architecture

### Build process

The collector binary is built during `docker build` via a multi-stage
Dockerfile:

1. The `ocb` binary is copied from the official
   `otel/opentelemetry-collector-builder:<version>` image
2. It's placed into a `golang:<version>-alpine` base (the official OCB image may
   ship an older Go than the contrib modules require)
3. Version placeholders in `builder-config.yaml` are substituted via `sed`
4. OCB generates the distribution module without compiling it
5. `docker/otel-collector/patch-dependencies.sh` applies the admitted transitive
   security versions and verifies the resulting `go.mod` and `go.sum` hashes
6. OCB compiles that verified module without regenerating its dependency graph

The OpAMP supervisor is built from the checksum-verified upstream 0.167.0 source
commit with the same process. Its tests run as the runtime UID before the binary
is copied into the final image. This avoids inheriting the Go toolchain and
module graph embedded in the upstream prebuilt supervisor image.

### Key files

| File                  | Purpose                                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builder-config.yaml` | OCB manifest — declares which components to include. Uses `__OTEL_COLLECTOR_VERSION__` and `__OTEL_COLLECTOR_CORE_VERSION__` placeholders substituted at build time. |
| `cmd/migrate/main.go` | Go-based ClickHouse migration tool (goose) with full TLS support                                                                                                     |
| `go.mod` / `go.sum`   | Go module for the migration tool                                                                                                                                     |

### Dockerfiles that build this collector

| Dockerfile                         | Description                                                          |
| ---------------------------------- | -------------------------------------------------------------------- |
| `docker/otel-collector/Dockerfile` | Standalone collector image (dev + prod targets)                      |
| `docker/hyperdx/Dockerfile`        | All-in-one image (includes collector, ClickHouse, MongoDB, API, App) |
| `packages/api/Dockerfile`          | API image with the isolated pipeline-preview collector               |

### Version configuration

The collector version is controlled by two variables:

- **`OTEL_COLLECTOR_VERSION`** — the Collector and contrib version (e.g.
  `0.167.0`)
- **`OTEL_COLLECTOR_CORE_VERSION`** — the version of the stable core modules
  (e.g. `1.73.0`)

The `ARG` defaults in the three Dockerfiles above are the only place that sets
them. Each Dockerfile also fixes the digest of the builder image, so only one
version can work. Do not pass these as build args from Compose, a script or
`.env`. The two lines still in the root `.env` do nothing.

## Included components

The runtime bundles the TLS-capable `migrate` command (with the Goose library),
not a separate general-purpose Goose CLI. Supervisor configuration is emitted by
the standard-library-only `cmd/supervisor-config` command.

Run the serializer unit tests without downloading dependencies:

```sh
GOPROXY=off go test ./cmd/supervisor-config
```

Components used by HyperDX internally are marked with their config references.
Components marked "user configs" are included so users can reference them in
custom OTel configurations without rebuilding the collector.

### Receivers

The factory IDs below are the canonical names reported by the pinned
`/otelcontribcol components` executable. Go module names such as
`filelogreceiver` and schema source kinds such as `filelog` are not config
factory IDs.

| Factory ID          | Module  | Used in                                                 |
| ------------------- | ------- | ------------------------------------------------------- |
| `nop`               | core    | OpAMP controller                                        |
| `otlp`              | core    | standalone configs, OpAMP controller, smoke tests       |
| `datadog`           | contrib | OpAMP controller (opt-in via `ENABLE_DATADOG_RECEIVER`) |
| `docker_stats`      | contrib | user configs                                            |
| `file_log`          | contrib | capability-gated pipelines and user configs             |
| `fluent_forward`    | contrib | standalone configs, OpAMP controller, smoke tests       |
| `host_metrics`      | contrib | capability-gated pipelines and custom.config.yaml       |
| `journald`          | contrib | capability-gated pipelines                              |
| `k8s_cluster`       | contrib | capability-gated pipelines and user configs             |
| `kafka`             | contrib | capability-gated pipelines                              |
| `kubelet_stats`     | contrib | capability-gated pipelines and user configs             |
| `prometheus`        | contrib | OpAMP controller, smoke tests                           |
| `syslog`            | contrib | capability-gated pipelines and smoke tests              |
| `webhook_event`     | contrib | capability-gated pipelines                              |
| `windows_event_log` | contrib | capability-gated pipelines                              |

Factory presence and runtime support are separate facts. Journald requires
`journalctl`, which is absent from the Alpine collector image. The Windows Event
Log factory parses config in the Linux build but can run only on Windows.
Kubernetes receivers require the corresponding in-cluster credentials.

### Processors

| Component              | Module  | Used in                                           |
| ---------------------- | ------- | ------------------------------------------------- |
| `batch`                | core    | config.yaml, standalone configs, OpAMP controller |
| `memory_limiter`       | core    | config.yaml, standalone configs, OpAMP controller |
| `attributes`           | contrib | user configs                                      |
| `cumulativetodelta`    | contrib | user configs                                      |
| `filter`               | contrib | user configs                                      |
| `groupbyattrs`         | contrib | user configs                                      |
| `k8sattributes`        | contrib | user configs                                      |
| `logdedup`             | contrib | user configs                                      |
| `metricstransform`     | contrib | user configs                                      |
| `probabilisticsampler` | contrib | user configs                                      |
| `redaction`            | contrib | user configs                                      |
| `resourcedetection`    | contrib | config.yaml                                       |
| `resource`             | contrib | user configs                                      |
| `span`                 | contrib | user configs                                      |
| `tailsampling`         | contrib | user configs                                      |
| `transform`            | contrib | config.yaml, standalone configs, OpAMP controller |

### Exporters

| Component    | Module  | Used in                              |
| ------------ | ------- | ------------------------------------ |
| `clickhouse` | contrib | standalone configs, OpAMP controller |
| `debug`      | core    | OpAMP controller                     |
| `nop`        | core    | OpAMP controller                     |
| `otlp`       | core    | included for utility                 |
| `otlphttp`   | core    | custom.config.yaml                   |

### Connectors

| Component            | Module    | Used in                                      |
| -------------------- | --------- | -------------------------------------------- |
| `clicksec_lifecycle` | local MIT | gateway log delivery and safe pipeline edits |
| `forward`            | core      | included for utility                         |
| `routing`            | contrib   | standalone configs, OpAMP controller         |

The gateway lifecycle connector is wired only for enabled gateway log pipelines.
It stores each identity-bearing input before destination fan-out, records
completion for every configured destination, and uses the supervisor's managed
custom-message bridge for an atomic old/held/new switch. Gateway ID is stable
for the managed agent; the entrypoint persists a bounded incarnation in
supervisor data unless both values are supplied explicitly. The reference
gateway persists that directory alongside lifecycle queues; see
[offline builds and recreation](../../docs/clicksec/runtime-offline-builds.md).
A held record is replayed from its neutral OTLP bytes after the next pipeline
revision is applied. Missing storage, identity, destination ownership, or
control bridge configuration fails collector startup closed.

Logs without `service.instance.id` are accepted and identified by their whole
content. See
[the decision](../../docs/clicksec/gateway-logs-without-instance-id.md).

### Extensions

| Component         | Module  | Used in                                  |
| ----------------- | ------- | ---------------------------------------- |
| `memorylimiter`   | core    | user configs                             |
| `zpages`          | core    | user configs                             |
| `bearertokenauth` | contrib | standalone-auth config, OpAMP controller |
| `file_storage`    | contrib | OpAMP controller (sending queue storage) |
| `health_check`    | contrib | config.yaml, standalone-auth config      |
| `opamp`           | contrib | used by OpAMP supervisor                 |
| `pprof`           | contrib | included for debugging/profiling         |

### Confmap Providers

| Provider | Module |
| -------- | ------ |
| `env`    | core   |
| `file`   | core   |
| `http`   | core   |
| `https`  | core   |
| `yaml`   | core   |

## Ingesting Datadog traces, metrics, and logs

The `datadogreceiver` contrib component is compiled into the binary so a Datadog
Agent can ship **traces, metrics, and logs** to HyperDX. The receiver runs a
single HTTP server on `:8126` that serves the Datadog intake API for all three
signals and translates them into OTLP, which flows through the existing
`traces`, `metrics`, and `logs` pipelines into ClickHouse. It is **opt-in**:

- In OpAMP supervisor mode, set `ENABLE_DATADOG_RECEIVER=true` on the API/ OpAMP
  process. `buildOtelCollectorConfig()` then emits the `datadog` receiver
  (listening on `0.0.0.0:8126`) and attaches it to the `traces`, `metrics`, and
  `logs/in` pipelines.
- In standalone mode, add a `datadog` receiver block to your collector config
  and add `datadog` to the `traces`, `metrics`, and `logs/in` pipeline
  receivers.

Point the Datadog Agent at the collector's `:8126` endpoint (e.g.
`DD_APM_DD_URL` for traces, `DD_DD_URL` for metrics, and the logs endpoint
config for logs).

### Authentication

In OpAMP supervisor mode, when collector authentication is enforced the receiver
authenticates against the team API keys (same as `otlp/hyperdx`) via the
`DD-API-KEY` header. Set the Datadog Agent's `DD_API_KEY` to a HyperDX team
ingestion API key.

## Overriding base components via `CUSTOM_OTELCOL_CONFIG_FILE`

The collector ships with a default `memory_limiter` processor sized for a small
(~2 GiB) container. On larger pods you typically want to switch to
`limit_percentage`/`spike_limit_percentage` mode so the limit scales with the
pod's memory allocation.

The OTel `confmap` package merges YAML maps **leaf-by-leaf** rather than
replacing a block wholesale, and the `memorylimiterprocessor` silently prefers
`limit_mib` over `limit_percentage` when both are set. The combination means you
cannot switch the default `memory_limiter` to percentage mode by leaf-merging
into the existing block — your percentage values land in `effective.yaml` but
the inherited mib values still win at runtime.

The supported pattern is to **define a new processor with a different name** and
swap the pipeline `processors:` lists in `CUSTOM_OTELCOL_CONFIG_FILE` to
reference it:

```yaml
# custom.config.yaml
processors:
  memory_limiter/custom:
    check_interval: 5s
    limit_percentage: 75
    spike_limit_percentage: 25

service:
  pipelines:
    traces:
      processors: [memory_limiter/custom, batch]
    metrics:
      processors: [memory_limiter/custom, batch]
    logs/out-default:
      processors: [memory_limiter/custom, transform, batch]
    logs/out-rrweb:
      processors: [memory_limiter/custom, batch]
```

After restart, the collector instantiates `memory_limiter/custom` (and not the
unused default `memory_limiter`). You can confirm by checking
`/etc/otel/supervisor-data/effective.yaml` and the `"Memory limiter configured"`
log line emitted at collector start.

### Example: tuning the `batch` processor

The default `batch` processor is sized for ClickHouse (`send_batch_size: 10000`,
`timeout: 5s`). If your workload needs lower-latency exports — for example,
latency-sensitive traces or a short-window smoke test that asserts shortly after
emitting — define a new `batch` with the tuning you want and swap the pipelines
to use it:

```yaml
# custom.config.yaml
processors:
  batch/lowlatency:
    send_batch_size: 1000
    send_batch_max_size: 2000
    timeout: 500ms

service:
  pipelines:
    traces:
      processors: [memory_limiter, batch/lowlatency]
    logs/out-default:
      processors: [memory_limiter, transform, batch/lowlatency]
```

Notes:

- You only need to re-declare the pipelines you want to retune; pipelines you
  don't mention keep the default `batch` from the base config. In the example
  above, `metrics` and `logs/out-rrweb` continue using the default `batch`.
- Processor list order matters. Keep `memory_limiter` ahead of the batch
  processor so back-pressure applies before batching.
- Larger batches are friendlier to ClickHouse (fewer inserts, fewer MergeTree
  parts). The defaults — `send_batch_size: 10000`, `timeout: 5s` — are the
  recommended starting point; only tune them when you have a specific reason.
- You can combine swap blocks. Define both `memory_limiter/custom` and
  `batch/lowlatency`, and reference both in the same pipeline (e.g.
  `processors: [memory_limiter/custom, batch/lowlatency]`).

You can verify the new processor is actually running (not just present in
`effective.yaml`) by querying the collector's Prometheus metrics endpoint on
port `8888` and looking for the new `processor` label:

```sh
curl -s http://localhost:8888/metrics | grep 'processor="batch/lowlatency"'
# otelcol_processor_batch_batch_send_size_count{processor="batch/lowlatency"} 15
# otelcol_processor_batch_timeout_trigger_send_total{processor="batch/lowlatency"} 15
```

### Lighter-weight option: env vars for the default `batch`

If you only need to tune `send_batch_size`, `send_batch_max_size`, or `timeout`
on the default `batch` processor and don't need to define a second processor,
the existing env vars also work without a custom config file:

- `HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE` (default `10000`)
- `HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE` (default `0`, meaning no upper bound)
- `HYPERDX_OTEL_BATCH_TIMEOUT` (default `5s`)

These are read directly from the base `config.yaml`, so they apply everywhere
the default `batch` is referenced. Use the swap pattern when you need different
settings for different pipelines, when you want to combine batch +
memory_limiter changes, or when you want to override `memory_limiter` (which has
no equivalent env-var path).

The same swap pattern works for any other base processor (`transform`,
`resourcedetection`, …) — define a new component with a different name and
re-declare the pipelines that should use it.

> Pipeline `processors:` lists live in `docker/otel-collector/config.yaml` (for
> OpAMP supervisor mode) and `docker/otel-collector/config.standalone.yaml` (for
> standalone mode). The OpAMP remote config from
> `packages/api/src/opamp/controllers/opampController.ts` intentionally does
> **not** set `processors:` on those baseline pipeline IDs, so their
> bootstrap+custom merge is not overwritten. Compiled `*/pipe-*` pipelines do
> own their processor lists and are protected by the managed guard below.

## Upgrading the OTel Collector version

### Step 1: Look up the core version

Check the upstream contrib manifest to find the core provider version that
corresponds to the new contrib version:

https://github.com/open-telemetry/opentelemetry-collector-releases/blob/main/distributions/otelcol-contrib/manifest.yaml

Look at the `providers:` section — the core version follows a different scheme
(e.g. contrib `0.149.0` corresponds to core `1.55.0`).

### Step 2: Update these files

Set both versions, the builder image digest and the source archive hash in all
three Dockerfiles:

- `docker/otel-collector/Dockerfile`
- `docker/hyperdx/Dockerfile`
- `packages/api/Dockerfile`

```dockerfile
ARG OTEL_COLLECTOR_VERSION=<new_version>
ARG OTEL_COLLECTOR_CORE_VERSION=<new_core_version>
```

Then update the table at the top of
`scripts/ci/__tests__/collector-version.test.mjs` and run the test. It names
every other file that still has the old version, such as our Go modules, source
patches and the pipeline preview:

```bash
node --test scripts/ci/__tests__/collector-version.test.mjs
```

A few stable contrib modules have their own version number. They are written out
in `builder-config.yaml` and need changing by hand. Our source patches and the
dependency lists are also checked by hash. Read what changed upstream before you
record a new hash.

The Compose files need no change. They use the version in the Dockerfile.

### Step 3: Verify

Build the image and check the version:

```bash
docker build -f docker/otel-collector/Dockerfile --target dev -t hdx-otel-test .
docker run --rm --entrypoint /otelcontribcol hdx-otel-test --version
docker rmi hdx-otel-test
```

## Adding a custom component

There are two approaches for including custom components, depending on whether
the component source lives in this monorepo or is published as a standalone Go
module.

### Approach A: Local source (monorepo development)

Best for active development — iterate on the component alongside the rest of the
codebase without needing to publish a Go module tag on every change.

1. Create the Go module under this package (e.g.
   `packages/otel-collector/receiver/myreceiver/`) with its own `go.mod`.

2. Add an entry to `builder-config.yaml` under the appropriate section with a
   `path:` directive pointing to the local module:

   ```yaml
   receivers:
     - gomod:
         github.com/hyperdxio/hyperdx/packages/otel-collector/receiver/myreceiver
         v0.0.0
       path: ./receiver/myreceiver
   ```

3. **Update the Dockerfiles** to copy the component source into the OCB build
   stage. Currently, only `builder-config.yaml` is copied. In both
   `docker/otel-collector/Dockerfile` and `docker/hyperdx/Dockerfile`, expand
   the `COPY` line in the `ocb-builder` stage:

   ```dockerfile
   # Before (only copies the manifest):
   COPY packages/otel-collector/builder-config.yaml .

   # After (also copies custom component source):
   COPY packages/otel-collector/builder-config.yaml .
   COPY packages/otel-collector/receiver/ ./receiver/
   ```

   Or, to copy everything at once (simpler, but any change to files in
   `packages/otel-collector/` will invalidate the Docker layer cache for the OCB
   build stage):

   ```dockerfile
   COPY packages/otel-collector/ .
   ```

4. Add the component to the relevant OTel config files and/or the OpAMP
   controller (`packages/api/src/opamp/controllers/opampController.ts`).

### Approach B: Published Go module (remote reference)

Best for stable, versioned components — especially useful for components shared
across repos or distributed to external users. No Dockerfile `COPY` changes
needed.

1. Publish the component as a Go module with a tagged version (e.g.
   `github.com/hyperdxio/my-otel-receiver v0.1.0`). For modules in a monorepo
   subdirectory, the Git tag must include the module path prefix (e.g.
   `packages/otel-collector/receiver/myreceiver/v0.1.0`).

2. Add an entry to `builder-config.yaml` **without** a `path:` directive — OCB
   will fetch it via the Go module proxy, just like contrib components:

   ```yaml
   receivers:
     - gomod: github.com/hyperdxio/my-otel-receiver v0.1.0
   ```

   No Dockerfile changes needed — OCB downloads it during `go mod download`.

3. Add the component to the relevant OTel config files and/or the OpAMP
   controller.

### Which approach to use?

|                             | Local (`path:`)      | Remote (`gomod:`)                 |
| --------------------------- | -------------------- | --------------------------------- |
| Dockerfile COPY needed      | Yes                  | No                                |
| Works with unpublished code | Yes                  | No — must be tagged and published |
| Dev iteration speed         | Fast — rebuild image | Must push, tag, wait for proxy    |
| Monorepo friendly           | Yes                  | Requires proper Go module tagging |
| Best for                    | Active development   | Stable/shared components          |

For most HyperDX development, **Approach A (local source)** is recommended. Use
Approach B when the component is mature and independently versioned.

## Managed pipeline final-configuration guard

Managed delivery now requires the `clicksec_guard` extension in the agent's
reported inventory. The API captures a versioned contract before fleet overlays;
conflicting overlays are refused without recording a new offer. Missing managed
components also refuse delivery instead of offering baseline ingestion.

The Collector's config converter validates the **final merged and expanded**
configuration before any component starts. The version 5 contract is a
one-element array under `extensions.clicksec_guard/managed.contracts`:
remote-last array replacement prevents custom-only leaves from merging into the
contract itself. Managed pipeline receiver/processor/exporter lists, full
managed processor definitions, exact definitions for every managed receiver,
lifecycle connector definitions, and allowed receiver/connector consumers (and
connector producers) are protected. When the API selects a managed team writer,
the contract also fixes the five baseline pipeline definitions and reserves the
`clickhouse` exporter type to the definitions captured by the server. A later
layer therefore cannot rewire baseline delivery or add a shared-environment
ClickHouse exporter. The API and Go checks also refuse noncanonical pipeline and
component-map IDs that the Collector parser would otherwise trim into a
protected route or definition. Other exporter types may still read shared
environment variables; remove broad shared writer credentials before any managed
production deployment. Pipeline receiver, processor and exporter references and
the service extension list must use canonical IDs too, so a new route cannot
consume a protected component through a parser-trimmed spelling. For a
server-selected managed team writer, the version 5 contract forbids the shared
`metrics/promql` pipeline and every `prometheusremotewrite` exporter. The
protected Prometheus receiver retains only the Collector's local `0.0.0.0:8888`
self-scrape. Contracts without a server-selected writer carry empty deny lists
and retain their existing pipeline and ownership protections; this slice adds no
general PromQL policy. A team-specific PromQL route needs a separate
authenticated destination design. The contract also carries the reserved
`logs/pipe-`, `metrics/pipe-`, and `traces/pipe-` prefixes so the API and Go
runtime apply one namespace policy. An added redaction exemption or an
uncontracted pipeline in that namespace is a conflict.

Custom batch/memory parameter tuning, independently named receivers/pipelines,
exporter transport settings and unclaimed signals remain supported. Changing a
managed receiver (including adding filelog operators), replacing a managed
processor chain or forking its claimed signal is refused. The shipped
`logs/json` custom fork therefore conflicts when managed pipelines claim OTLP
logs; `traces/json` remains allowed when traces are unclaimed. The `*/pipe-*`
namespace is reserved for compiled pipelines. This guard protects composition
with a trusted remote policy; it is not a sandbox against an operator who
controls the binary or the final configuration file, nor does it protect an
already-running old agent.

The three Collector build paths install `extension/clicksecguard` into the OCB
output after dependency graph verification. The installer pins the generated OCB
0.167.0 `main` to its build-info declaration, single `CollectorSettings`
declaration and guarded `run(settings)` error path, then wraps the factory and
config-provider settings on that value. Additional settings literals, launch
statements or changed hooks fail the build. It uses existing pinned Collector
modules, preserving the dependency checksum gate. The extension refuses startup
if its companion converter was not executed.

Run local guard tests with:

```sh
cd packages/otel-collector/extension/clicksecguard
GOPROXY=off go test ./...
```

`TestCompilerWriterWireContract` skips unless `CLICKSEC_TEST_WRITER_CONFIG`
names a compiler-generated writer configuration JSON file. The S72 ledger
records an opt-in run with that file; the ordinary `go test ./...` result alone
is not the writer wire proof.

Roll out the API and version 5 guard-capable Collector images as a coordinated
change, then verify fresh inventory and an applied guarded configuration. Old
agents are refused new managed offers; new agents reject cached managed configs
that lack the contract. Stage both artifacts and account for this transition
before restarting ingestion. Incompatible custom files cause startup/config
application failure until corrected. An API refusal leaves the prior
configuration in place; this is not evidence that the prior configuration was
safe. See the P2 final-guard report for rollout gates.
