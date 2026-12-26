---
'@hyperdx/common-utils': minor
'@hyperdx/api': minor
'@hyperdx/app': minor
---

Add typed filter, sampling, redaction and enrichment processors to ClickSec
pipelines.

Four parameterised processors join the existing presets: `filter/drop`
(drop log records whose attribute exactly matches listed values),
`sample/probabilistic` (keep a deterministic, attribute-keyed share of log
records; records without the key are kept), `redact/sensitive` (mask named
attributes and named sensitive value classes, including in the event body) and
`enrich/static` (insert constant attributes without overwriting). Every
parameter is structured and validated by one shared schema; there is no
free-form OTTL, pattern or config fragment, and `clicksec.*` identity
attributes can be neither forged nor masked. The shared compiler renders them
in authored order onto the maintained Collector components, keeps the two
log-only processors out of metric pipelines, and the preview runner admits
only configs it would itself render. The pipeline editor authors each one with
typed fields and inline validation, and warns when a log-only processor sits
in a pipeline that collects no logs.
