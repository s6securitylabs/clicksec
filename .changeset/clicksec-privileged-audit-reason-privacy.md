---
'@hyperdx/api': patch
---

Omit caller audit reasons containing recognizable Bearer or Basic credential
forms, including mixed-case/embedded forms, scheme labels, quoted/bracketed
values and recognized zero-width separators. Preserve the existing safe omission
message and bounded validation. Conservative matches can omit ordinary text;
opaque secrets without recognizable syntax remain outside this filter.

Seven governance reason validators reject newly matching reasons. Historical
trusted-ID receipts containing newly filtered raw reasons refuse exact-match
reuse and can block pinned workflows. Historical rows are unchanged; inventory
and reconciliation must preserve their recovery fences.
