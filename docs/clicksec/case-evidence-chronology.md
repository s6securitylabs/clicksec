# Checked investigation evidence time

Hot and original-version archive attachments derive event time from the checked
row and the owned Source's retained direct timestamp column. The request's
`observedAt` field remains accepted for older clients, but it cannot set
timeline chronology. The strict request body refuses a caller-supplied
verification marker. Notes and saved query windows remain operator metadata.

Direct column names, including quoted names, are supported. The seven native
tables retain their known `Timestamp` or `TimeUnix` clock when an older source
snapshot lacks the expression. Other absent clocks, SQL timestamp expressions,
missing values and invalid calendar dates remain unknown. No timestamp SQL is
evaluated or added to a storage query. Native ClickHouse timestamps without a
suffix use the supported UTC storage contract. Case Date metadata retains
milliseconds; the checked payload keeps its original timestamp precision.

New verified time receives a server-created metadata marker. Timeline reads
derive time from the checked payload again, or retain an already verified time
when that payload is unavailable. An old unmarked caller timestamp cannot gain
authority from missing evidence. Unknown event time stays visibly unknown and
sorting falls back to the server's attachment time. Existing evidence identity,
content pins, availability reasons, query contexts and ownership checks remain
the authorities for payload resolution.

Verification: tests first exposed caller-controlled chronology and unmarked
historical dates. The focused parser, router and timeline suites pass 38 tests;
the broader checked-reader/resolver run passes 64. Fresh API types and scoped
lint pass. An isolated real Express router/MongoDB persistence proof confirms
timestamp replacement, strict marker refusal and retained verified time after
the Source clock changes and the row becomes unavailable. Its authentication
and row reader are explicit fixture seams. The added real ClickHouse integration
regression and packaged browser chronology journey remain acceptance work.
