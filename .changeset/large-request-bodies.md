---
'@hyperdx/api': patch
---

The API reads requests over 100 KB only from callers with a valid session or
access key, and only when they state their length and are not compressed;
otherwise it answers 401 or 413. URL-encoded forms can be at most 100 KB for
every caller. ClickHouse queries from the command line tool do not state a
length, so they can be at most 100 KB. When too many large requests arrive
together, the API answers 503 with a `Retry-After` header.
