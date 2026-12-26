---
'@hyperdx/api': patch
'@hyperdx/common-utils': patch
---

ClickSec does not start when `MONGO_URI` begins with `mongodb+srv://`, because
the MongoDB driver can be sent to a false server in that form. Use the
`mongodb://` form with the names of the servers.

The reference install uses MongoDB 8.0.40, and the app image newer Alpine
packages. uuid and fflate are updated for high alerts that could not be reached
in ClickSec. The app image no longer contains test files.
