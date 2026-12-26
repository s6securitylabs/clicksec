# ClickSec upstream and migration policy

> **Historical — not normative.** This document records the original ClickSec
> upstream and migration policy as of 2026-08-12. It is kept for its
> reasons and no longer decides anything.

## Lineage

The ClickSec replacement line starts from HyperDX commit
`b9430a625c2bf7938c467b84dc6f20c891e571fa` on 2026-08-12. The Git remote named
`hyperdx-upstream` points to `https://github.com/hyperdxio/hyperdx.git`.

## Upstream-first rule

For every capability, implementation selection follows this order:

1. configure an existing HyperDX/ClickStack capability;
2. extend an existing typed HyperDX service, component, model, or theme seam;
3. compose a maintained OpenTelemetry, ClickHouse, Apache Kafka, Apache Flink,
   Apache Iceberg, or other approved open-source component;
4. add a narrowly scoped ClickSec module;
5. fork or create infrastructure code only after an architecture decision
   records why the preceding options fail.

This applies to frontend primitives as well as backend infrastructure. ClickSec
must not grow parallel table, chart, query, form, theme, authentication,
collector-management, or configuration systems.

## Dependency admission

Every new platform dependency records:

- upstream repository and exact version or commit;
- license and redistribution obligations;
- release and vulnerability-update process;
- operational owner and failure boundary;
- data formats and protocol contracts;
- exit or replacement strategy.

Alpha, deprecated, unmaintained, source-unavailable, or mandatory-license
components cannot become required open-core dependencies. They may be isolated
behind an optional integration after review.

## Keeping the fork healthy

- Fetch `hyperdx-upstream/main` regularly and integrate small upstream batches.
- Keep ClickSec-specific code in named capability boundaries.
- Avoid broad product renames until extension seams and deployment artifacts are
  stable; mechanical divergence makes upstream updates harder.
- Preserve upstream tests and add ClickSec contract tests beside them.
- Maintain original MIT notices and third-party attribution.
- Run lint, type checking, unit, integration, ingestion smoke, and Playwright
  suites before promoting an upstream sync.
