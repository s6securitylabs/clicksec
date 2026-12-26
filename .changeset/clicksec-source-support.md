---
'@hyperdx/common-utils': patch
'@hyperdx/app': patch
---

Show what each pipeline source has actually been proven to do.

Every source in the pipeline editor now states its runtime support from one
shared matrix: runtime proven (with the end-to-end test that proves it), not
runtime-tested, or not supported on ClickSec agents. A Collector component
that exists, or a configuration that loads, is no longer implied to work.
Syslog is proven only for TCP RFC 5424. The fleet OCSF option now explains
that OCSF classes come from security parsing of event content.
