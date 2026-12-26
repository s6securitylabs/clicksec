# Historical correlation investigation queries

Attaching an owned evaluated correlation finding retains both candidate search
contexts from the persisted execution. The first context uses the evaluated
first predicate and starts one `withinMinutes` interval before the execution
window. The second uses the evaluated second predicate and the execution window.
Both retain their predicate language, SELECT aliases and shared filters. No
current rule or saved search supplies replacement metadata. The captured Source
clock adds an exact nanosecond upper-bound filter to both contexts, preserving
the evaluator's exclusive end despite ordinary search's inclusive end default.

The evaluator's exact `entity:` group supplies a bounded entity value. The API
adds the same escaped `toString(entityExpression)` constraint to both contexts.
Missing or unsupported groups remain unknown. Negative, malformed or expanded
windows beyond the existing 31-day search bound refuse attachment. Existing case
metadata and reference limits remain in force.

The case view labels first- and second-stage candidates separately and explains
the lookback. Candidate searches do not reconstruct exact matched pairs or
assert that returned rows are retained finding evidence. Links require the
current owned Source to match the captured connection, database, table, signal
and evaluated timestamp expression. Missing old correlation metadata, unknown
entities or changed Source authority withhold links; the saved rule and finding
metadata remain available in the case and export.

Verification: tests first exposed the absent two-stage context, stripped Case
schema fields and misleading one-stage UI link. Pure context/schema and app
tests cover retained predicates, lookback, aliases, entity escaping, bounds and
unknown authority. An isolated actual MongoDB controller/schema regression
verifies immutable metadata after current rule edits and history/execution
deletion, with idempotent attachment. This seeds committed execution metadata;
it does not prove scheduler evaluation, actual ClickHouse candidate results or
the packaged correlation browser journey. Those acceptance proofs remain open.
