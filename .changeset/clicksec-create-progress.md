---
'@hyperdx/app': patch
---

Show a pipeline create in progress. The Create pipeline buttons now show a
loading state while the new pipeline is saved and selected, instead of only
turning disabled, which on a cold server looked like a lost click.
