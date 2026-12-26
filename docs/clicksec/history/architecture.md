# ClickSec brownfield architecture

> **Historical — not normative.** This document records the original ClickSec
> architecture reasoning as of 2026-08-12. It is kept for its reasons
> and no longer decides anything.

## Product boundary

ClickSec is intended to replace the operational roles of Cribl and Splunk for
collection, routing, log aggregation, searchable retention, and security
investigation. It is not a new observability UI placed beside HyperDX.

The product extends the complete HyperDX/ClickStack monorepo. Existing HyperDX
capabilities remain the system of record for search, charts, tables, dashboards,
alerts, source configuration, authentication, and ClickHouse query construction.

Vendor neutrality applies to inputs and outputs. ClickHouse is the required
native interactive backend. S3-compatible Parquet is the required open archive
and firehose backend.

## Runtime topology

```text
applications, hosts, networks, clouds, security products
                         |
                         v
             OTel Collector edge agents
                         |
                         v
          OTel Collector aggregation gateways
             | processing and routing |
             |                         +--> vendor-neutral exporters
             |                         +--> optional Kafka buffer
             |
             +--> ClickHouse --------------------------+
             |     indexed hot/warm searchable data    |
             |                                          v
             +--> S3-compatible Parquet/Iceberg <-- ClickSec / HyperDX
                   archive, replay, lake access          UI and API

control plane: HyperDX API + MongoDB + existing OpAMP service
```

## Reused platform components

### HyperDX application and API

The fork retains the complete HyperDX application rather than copying selected
screens into another frontend. ClickSec additions use its existing Next.js,
React, Mantine, semantic-token, TanStack Query, table, chart, state, API,
authentication, Storybook, Jest, and Playwright patterns.

The ClickSec brand is implemented through the existing brand-theme registry. The
deployment default is a light color mode. Dark mode remains available as a user
accessibility preference. ClickSec does not introduce Tailwind, shadcn, a second
chart library, or a second table framework.

### ClickHouse

ClickHouse stores the live searchable event plane:

- raw and parsed logs;
- security events and findings;
- metrics and traces;
- normalized OTel resource and event attributes;
- materialized views and indexes for common security searches;
- detections, alert evaluation results, and investigation projections where an
  analytical store is appropriate.

Raw source fields are preserved. Normalization into OTel semantic conventions,
OCSF, or ECS is additive and must never destroy the original event.

### MongoDB

MongoDB remains the metadata and control-plane database used by HyperDX. It
stores tenants, users, sources, connections, saved searches, dashboards, alerts,
API keys, and fleet/configuration metadata. Logs and telemetry payloads must not
be stored in MongoDB.

### OpenTelemetry Collector and OpAMP

The HyperDX monorepo already contains a custom Collector distribution and an
OpAMP server with agent persistence. ClickSec extends those seams for:

- agent and gateway enrollment;
- desired versus reported configuration;
- health, version, capability, and drift reporting;
- staged and canary configuration rollout;
- certificate and ingestion-key rotation;
- rollback to the last known-good configuration;
- inventory and topology projections in the UI.

ClickSec agents are built from upstream Collector and Collector Contrib
components. A ClickSec-only receiver, processor, or exporter is allowed only
when no maintained upstream component satisfies a documented contract.

## Data pipeline contracts

### Inputs

The initial connector catalogue is assembled from maintained Collector Contrib
receivers and includes OTLP, syslog, file logs, journald, Windows Event Log,
Kafka, HTTP/webhook, Kubernetes, host metrics, cloud service APIs, and supported
network/security sources. Receiver availability is capability-driven; a pipeline
cannot be deployed to an agent that lacks its required component.

### Processing

Gateways provide batching, memory limiting, persistent queuing where supported,
filtering, sampling, transformation, redaction, enrichment, tenancy tagging, and
routing. Pipeline definitions are declarative, versioned, validated before
rollout, and rendered to Collector configuration by one shared compiler.

### Outputs

ClickHouse and the S3-compatible lake are first-class destinations. Other
destinations use maintained OTel exporters or protocol-compatible sinks. The
control plane exposes exporter health and delivery lag without pretending that
all destinations support ClickHouse search semantics.

### S3-compatible Parquet lake

The production lake path must not use the deprecated OTel Parquet exporter. The
target design is:

1. Aggregation gateways publish durable batches to an Apache Kafka-compatible
   buffer when independent delivery guarantees are required.
2. A maintained Apache Flink/Iceberg sink writes partitioned Parquet objects to
   S3-compatible storage.
3. ClickHouse queries the Parquet or Iceberg data directly for archive search,
   restore, and replay.
4. Partitioning, compaction, retention, schema evolution, encryption, and tenant
   isolation are explicit policies rather than application conventions.

**Amendment, 2026-08-21 — default lake sink is the Apache Iceberg Kafka Connect
sink.** As of 2026-08-21 the Apache Iceberg Kafka Connect sink is the default
lake sink, and the maintained Apache Flink/Iceberg sink named in item 2 above is
superseded as the default and retained as the escalation path. Items 1,
3 and 4 are unchanged.

For smaller installations, ClickHouse may export bounded partitions to S3 in
Parquet format. That profile is not described as an independent firehose because
it depends on successful ClickHouse ingestion first.

## ClickSec capability layers

ClickSec adds the product capabilities that ClickStack does not yet provide as a
complete Cribl/Splunk replacement:

1. **Fleet:** edge and gateway inventory, enrollment, upgrades, health, drift,
   rollout waves, and rollback.
2. **Pipelines:** reusable sources, processors, routes, destinations, secrets,
   validation, versioning, and promotion between environments.
3. **Delivery:** throughput, loss, retry, backpressure, queue, lag, and cost
   visibility from source to every destination.
4. **Lake:** ClickHouse retention tiers, S3/Parquet lifecycle, replay, restore,
   and legal-hold controls.
5. **Security:** fast event search, saved searches, detections, correlations,
   alerts, investigation timelines, and cases.
6. **Governance:** tenant isolation, RBAC, audit trail, secrets, policy,
   redaction, and configuration provenance.

## Engineering boundaries

- Upstream functionality is reused before ClickSec code is introduced.
- Product features import shared HyperDX components and services; they do not
  create local copies of tables, charts, controls, query clients, or themes.
- ClickSec-specific domain code is grouped by capability and exposed through
  typed public boundaries. It is not scattered through unrelated HyperDX
  modules.
- Upstream modifications remain small and documented so HyperDX security and
  feature updates can be merged regularly.
- Every team-scoped operation preserves HyperDX tenant filtering and business
  context instrumentation.
- Every configuration mutation is authenticated, authorized, validated,
  versioned, auditable, and reversible.
- A supported integration may be commercial, but no commercial license may be
  required to run the ClickSec open core. Bindplane is therefore an optional
  integration, not the mandatory fleet backend.

## Foundation acceptance gates

- The product boots from the HyperDX/ClickStack monorepo with ClickHouse,
  MongoDB, OTel Collector, API, UI, and OpAMP services.
- A ClickSec deployment theme uses the existing theme registry and defaults to
  light mode without adding a second styling system.
- One test pipeline can enroll an edge collector, deliver an OpAMP
  configuration, and report applied or failed state.
- The same fixture stream can be routed to ClickHouse and to a durable lake
  path, with record counts and delivery failures observable at each boundary.
- ClickHouse search returns live data and can query a frozen Parquet/Iceberg
  fixture from S3-compatible storage.
- Existing HyperDX unit, integration, and Playwright suites remain green.
- Direct imports of new UI/chart/table frameworks fail an architecture check.
