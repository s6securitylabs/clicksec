# Lake signal support

Each signal is assessed independently. Passing the logs path does not imply
schema, identity, query, restore, or replay fidelity for another signal.

| Signal  | Status    | Evidence and impact                                                                                                                                                                                                                                            |
| ------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Logs    | supported | Plans 03-05 prove the selected Connect mapping, deterministic log ID preservation, encrypted snapshot/object delivery, tenant-bounded direct read, immutable-cohort export and repeat restore. Phase lifecycle/replay closure is still required.               |
| Traces  | deferred  | A deterministic span identity vector exists, but no selected Connect trace table mapping, live archived span schema, archive query, cross-tenant negative, or replay-fidelity proof exists. No Phase 8 trace support claim.                                    |
| Metrics | deferred  | Deterministic identity vectors cover gauge, sum, histogram, exponential histogram and summary points, but no selected per-point lake mapping, archived reader schema, cross-tenant negative, or replay-fidelity proof exists. No Phase 8 metric support claim. |

Unsupported/deferred signals remain on their existing hot-store and configured
delivery paths. They must not be silently routed into the logs table or reported
as archived. Adding either signal requires a new versioned mapping and the same
identity, isolation, encryption, query, restore, replay, reconciliation and
supply-chain gates as logs.
