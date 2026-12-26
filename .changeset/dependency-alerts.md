---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

Update zod, axios, es-toolkit and several development tools to versions without
known high security alerts. When a request has very many mistakes, the API now
reports at most 1,000 of them.
