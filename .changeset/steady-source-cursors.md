---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

Isolate Kafka source consumer groups by tenant, pipeline and source; verify
kubelet certificates with service-account trust; persist managed file offsets
and expose the initial file read position. Record tested syslog, file and
webhook adapter behavior with explicit acceptance limits.
