# Author query field mappings for a custom log source

Open **Sources → Schema** beside an existing source. The Schema action in the
search source menu opens the same editor. The editor reloads the saved source by
its ID under your current team. A role with `pipeline:write` permission is needed
to save; readers can inspect saved mappings and check their server resolution.

For a custom log source, enter its logical dataset name (`index`) and select the
origin (`source`), format (`sourcetype`), event-time (`_time`) and original-record
(`_raw`) columns. These names preserve your own meanings. The logical dataset
labels this authorized source's table. It neither chooses another table nor
filters rows, creates a physical ClickHouse index or grants access. There is no
separate dataset registry in this editor.

This version supports explicit top-level column identifiers. Origin and format
require `String` or `LowCardinality(String)`, the original record requires
`String`, and event time requires `DateTime('UTC')` or `DateTime64` with an explicit
UTC timezone. `_time` must match the native source event-time configuration. If
that configuration is an expression, edit the source configuration first, then
reload the mappings.

Describe how the original record is retained and confirm that the selected
column retains it verbatim. This is your declaration. A column name, schema check
or successful resolution cannot prove that the stored records are original.

**Save mappings** writes a revision through the native API, reloads the source
and checks the saved mapping against current server metadata. Saving and
resolution have separate statuses. If a save succeeds but resolution fails,
read the advice and use **Check saved mappings** to retry the read. A successful
check does not run a search or inspect record contents.

**Refresh table fields** reads the current columns for this source, even before
the first mapping is saved. Use it after a table schema change or a temporary
metadata failure. **Check saved mappings** also refreshes these choices, and
**Reload saved mappings** refreshes fields for the reloaded source binding. Your
dataset, column choices and retention declaration stay in the open draft.
Refreshing clears the retention confirmation. Review the current fields, replace
any removed column and confirm retention again before saving. Saving stays
disabled while fields are refreshing or unavailable.

When someone else saves first, your unsaved choices stay in the dialog and
saving stops. **Reload saved mappings** shows the current saved version without
replacing your draft. **Use saved mappings** replaces the draft; **Review my
draft for current binding** explicitly adopts the current revision and binding
while keeping your choices. Review every column and confirm retention again
before saving. The browser also sends the reviewed binding, so a binding change
that reaches the server before the browser sees it is refused.

A transient refresh failure keeps an open draft in place. Closing the dialog
ends that editing session. A change of user or team requires a new authorized
source read; the previous team's draft is not reused.

Installation-owned and exact-read sources retain their write restrictions.
Local-only mode cannot save or resolve mappings through this server workflow.
A server refusal remains authoritative even when a role allows ordinary custom
source writes.

This is bounded V04-1 source functionality. Exact-candidate installed browser,
MongoDB persistence/concurrency and ClickHouse verification remain separate
acceptance work. It does not complete V04-1, V04 or V05.
