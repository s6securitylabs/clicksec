---
"@hyperdx/app": patch
"@hyperdx/api": patch
"@hyperdx/common-utils": patch
---

Three fixes taken from HyperDX:

- The web server no longer keeps a little memory for every request to the API.
- A SQL filter with "settings" inside a name or a text, such as
  `AppSettings = 'x'`, is no longer cut off at that word.
- Updating a saved search always keeps its original author.
