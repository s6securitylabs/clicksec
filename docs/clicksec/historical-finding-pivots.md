# Historical finding query pivots

An investigation finding captures the evaluated rule, owned source, predicate,
filters and UTC window. Its search context now also retains the exact SELECT
expression from the immutable execution query configuration. A predicate such as
`action = 'failed-login'` therefore reopens with its evaluated `Body AS action`
alias. Current rule edits and history deletion cannot change the case's copy.

Only the bounded SELECT string is copied from retained configuration. Other
configuration fields do not enter case metadata. Missing older SELECT metadata
does not acquire aliases from a current rule; malformed recorded SELECT metadata
refuses attachment rather than silently dropping it. The existing search URL
serializer preserves the expression, source, language, filters and window.

The focused regression passes 12 API metadata tests and 10 app URL/component
tests. A separate isolated MongoDB controller check persists the evaluated
SELECT, changes the current rule, deletes finding history, and verifies the
retained case export plus foreign-owner refusal. This is metadata persistence
evidence; the existing real HTTP integration suite also includes the regression,
and the broader normal browser journey remains a separate acceptance gate.

This repair covers reopening an evaluated predicate. Bounded correlation
investigation still requires separately labelled first/second predicates,
lookback and evaluated entity context. It does not yet claim the whole P5/P6
operator journey, evolving live-tail or cross-signal browser acceptance.
