# Measured team usage

Owners and administrators can open Team → Usage and refresh the authenticated
team's measurements. `GET /governance/usage` uses no prices; the read-only `POST`
accepts only optional currency and hot-GiB-month, archive-GiB-month and delivered
million-unit prices. Team, user and role come from server authentication. Price
inputs require an explicit three-letter currency, nonnegative decimal values
with at most six decimal places and a maximum value of 1,000,000. No provider
price, replication factor or future traffic is inferred.

Hot usage checks the private managed database and all eight UUID-bound,
receipt-clock tables. It sums active physical parts, including stored
duplicates, and returns exact decimal UInt64 row and compressed/uncompressed
byte counts. Metadata, inactive parts and replica overhead are excluded.
Changed ownership, missing tables, ambiguous rows, automatic TTL, overflow and
an in-flight storage mutation leave the measurement unknown.

Archive usage counts only published owned v2 Parquet original versions. It
deduplicates repeated references by key and exact VersionId, distinguishes
different versions at the same key and checks original VersionId, ETag and
bytes with actual object-store HEAD requests. A replacement at the current key
does not substitute for its original. Legacy manifests, conflicting references,
missing versions or an inventory over 128 manifests/256 references refuse the
measurement. The observation has a 45-second deadline. Unpublished objects,
replacement versions, metadata and shared catalog storage remain separate
unknown denominators.

Destination volumes cover a stated five-minute window with complete 15-second
per-instance exporter samples. They count acknowledged exporter increments and
are advisory, including retries. Missing series, gaps, resets, unsafe counters
and disabled destinations are unknown. Native archive envelope aggregates do
not establish counts for original spans or metric points. This view does not
claim authoritative ingress bytes, unique delivery billing or monthly traffic.

Storage estimates hold current bytes constant for 30 days and use binary GiB
(1,073,741,824 bytes). BigInt arithmetic keeps counts above JavaScript integer
precision exact. Costs are rounded down by less than one millionth of the
chosen currency. Absent prices and failed measurements produce no estimate.
The response always declares `complete: false` and lists its exclusions; these
are scoped estimates, not a complete operating invoice.

The browser partitions cached queries by team, user, role and prices, hides
data after permission loss or a request error, and never retries the read-only
price request automatically. Measurement availability, missing rates and
coverage assumptions are visible alongside the observations. Private storage
credentials, database UUIDs and destination URLs are not returned.

Verification includes exact count/cost and counter adversarial tests, actual
Mongo ownership and role checks, actual eight-table hot measurements, and a
normal managed product exporting every native signal family before each current
archive key is overwritten. The public usage response still observes the seven
original versions and computes only explicitly priced estimates. Full P7
denominators, retention execution, catalog protection and browser acceptance
remain tracked in the active plan.
