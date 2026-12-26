---
'@hyperdx/app': patch
---

Lock the pipeline editor while a new pipeline is being created.

Creating a pipeline waits for the server before selecting it, and during that
window the editor still showed the previous pipeline, so anything typed there
was discarded when the new pipeline appeared. The editor and create controls
are now disabled until the new pipeline is selected, and a newly selected
pipeline's draft is never mixed with the previous one.
