# What happens to the native delivery code

Decision for issue #32, 23 December 2026.

**Remove it.** Keep the ordinary pipeline path, which already does the job, and
keep the few small checks that protect real data.

"Native delivery" here means the code that tried to give every event a permanent
identity and follow it from the collector to storage and into an archive. It
does not mean the Linux and Windows host agents (#23, #24) or MISP's own paging.

## Why

- Production does not use the event identity this code supports (#32, #34).
- No compose file, deploy script or `.env` in this repo sets the settings that
  turn it on: `CLICKSEC_NATIVE_ARCHIVE_WORKER_ENABLED`,
  `CLICKSEC_NATIVE_ARCHIVE_PROVIDERS_PATH` and
  `CLICKSEC_MANAGED_TENANT_BINDINGS_FILE`.
- Its own documents say normal use was never switched on, or was still waiting
  for proof.
- It is not free. It runs database transactions and checks on ordinary collector
  requests, and it is a large part of what #29 would otherwise have to port.

## What collector durability (#12) needs

| Need                                               | What provides it                                                                                                                                                                                                                                                            | Needs native code? |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Records saved to disk before they are acknowledged | The standard ClickHouse exporter queue, saved to disk with fsync (`pipelines/standardDurability.ts`). Gateway log pipelines that receive only OTLP also use the ordinary `clicksec_lifecycle` connector, which saves each record before accepting it.                       | No                 |
| A persistent edge queue with a finite size         | On an edge collector, every remote pipeline destination has its own on-disk queue with a fixed limit (`pipelines/queuePolicyConfig.ts`, `destinationQueueConfig.ts`). The built-in `logs/edge-forward` path that #12 describes is separate and still has to be fixed there. | No                 |
| An outage test                                     | A test that stops the destination, kills the collector and counts marked records. #12 still has to run it.                                                                                                                                                                  | No                 |

The native connectors save records too, but they do it a second way, with a
different file format, for the event identity we do not use. Removing them does
not finish #12, and it takes nothing away from it.

## Family by family

| Family                                | What it does                                                                                                              | Needed by a production install?                                  | Needed by #12? | Decision                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------- |
| Archive and snapshot                  | Seals and reads fixed snapshots of an Iceberg archive, with its own provider registry, worker, API routes and Java reader | No. Needs settings nothing here sets                             | No             | Remove                                                                                                     |
| Archive checks on collector offers    | Refuses to send a config with a `lake-firehose` destination unless the provider registry approves it                      | No. Without the registry such a config is always refused         | No             | Remove. The destination stays, but switched off (see below)                                                |
| Retained and origin                   | Keeps the original bytes of each event and the plans of older pipeline versions                                           | No. Applies only to gateway pipelines on managed-writer installs | No             | Remove                                                                                                     |
| Usage                                 | Counts events by that identity and shows them on the Usage tab                                                            | No. Shows "unavailable" without the retained path                | No             | Remove, including its section of the tab                                                                   |
| Collector offer                       | Adds identity records to the transaction that offers a config to a collector                                              | No                                                               | No             | Remove. The ordinary offer and its stale-offer checks stay                                                 |
| Gateway membership and source profile | Locks and markers used only by the families above                                                                         | No                                                               | No             | Remove. The marker on stored pipelines must still load                                                     |
| Managed writer generations            | Keeps old database credentials alive for retained plans                                                                   | No                                                               | No             | Remove. Ordinary managed teams, credentials and rotation stay                                              |
| Native storage columns                | Adds columns for original bytes to the tables of new managed teams                                                        | No                                                               | No             | Stop adding them. Existing columns stay                                                                    |
| Go collector parts                    | Three extra lifecycle connectors, two preparation exporters, two ClickHouse exporter variants and the driver behind them  | No                                                               | No             | Remove. Keep `clicksec_lifecycle`, `clicksec_archive`, the standard ClickHouse exporter and its JSON check |
| Unused lake and lifecycle files       | Policies and adapters that only their own tests load                                                                      | No                                                               | No             | Remove after checking each one                                                                             |

These have "native" in the name but are ordinary features, so they stay:

- `lifecycle/productionNativeRestore.ts`, which restores small archives into
  ClickHouse, and the column helpers in `lake/archiveSignals.ts`.
- `nativeClientFingerprint`, which reads the collector's TLS certificate.
- `createNativeClient`, the ordinary ClickHouse client.

## Legal holds

A legal hold is refused today if the team has any native archive record, because
nothing stops the Iceberg catalog from expiring those snapshots. Removing the
writer does not remove data that was already written, so removing that check
outright would be wrong.

We keep it, in a much smaller form. It looks in the three old collections and
refuses the hold if the team has a record there. The separate checks on hot
tables, archive objects and `lake-firehose` pipelines do not change.

The old code also refused to start new `lake-firehose` delivery while a hold was
active. That check goes, because `lake-firehose` delivery can no longer start at
all.

## `lake-firehose` stays switched off

This was changed after review. The first version of this decision removed the
archive checks and left the destination usable. Those checks were the only thing
stopping it: without them, a team could start making an Iceberg copy that a
legal hold cannot protect and that can outlive the copy in ClickHouse.

So the destination stays in the code but cannot be used:

- It cannot be added to a pipeline or turned on, whether by editing, rolling
  back or importing a bundle.
- A collector is never sent a config that contains one.
- A stored pipeline that has one still loads, and its name, sources, processors
  and routes can be edited.
- In a pipeline that was never turned on, the destination can be turned off or
  removed, and the pipeline can be deleted. Its version history must show that
  it was never on.
- In a pipeline that is on, the destination **cannot** be turned off or removed,
  and the pipeline cannot be turned off or deleted. Events may be waiting to be
  sent. The safe-change workflow cannot help, because it needs the gateways to
  confirm, and the server does not answer them while their config contains this
  destination. Until that is solved, collectors with the same role in that team
  keep the config they have and get no new one. This can only affect an install
  where an older release turned such a pipeline on.
- In a pipeline that was on and is now off, the destination cannot be turned off
  or removed either. It does no harm there, because a collector is only sent
  pipelines that are on.
- A legal hold is still refused for a team that has one in a pipeline.

Issue #66 may bring it back.

## Existing installs

- Nothing is dropped or rewritten. There is no migration.
- Stored pipelines that carry `nativeRetainedSourceProfile` or
  `nativeUsagePlanNonce` still load, as do agents with `nativeUsagePlanNonce`.
- Stored native exports still appear in the operation history, without their
  private details. Unfinished ones are not run, and cancelling one closes it at
  once. New ones cannot be requested.
- The managed team file still loads if it has the old writer, lease or storage
  entries. They are kept as found and not used.
- The ordinary lifecycle connector already refuses the newer saved-state
  versions that only native connectors write. That does not change.

## What is left behind

These can be deleted later, with the owner's approval.

- MongoDB collections: `nativearchivemanifests`, `nativearchiveproducerintents`,
  `nativearchiveproviderbindings`, `nativegatewaymemberships`,
  `nativeretainedoffercohorts`, `nativeretainedstatuses`,
  `nativeusageobservations`, `nativeusageofferedplans`, and any others from code
  removed earlier.
- MongoDB fields: the two pipeline fields and one agent field named above.
- ClickHouse columns on managed team tables: names starting
  `__clicksec_native_`, `__clicksec_pristine_` and `__clicksec_origin_`, and
  `__clicksec_processed_otlp`. The identity columns on ordinary tables belong to
  #34.
- Entries in the managed team file: `writerSnapshot`, `writerLeaseGroups`,
  `writerGraphSnapshots`, `nativeOriginals` and `nativeOrigins`.
- Collector queue files belonging to native connectors.

Look at the collectors' queues on disk before the upgrade. A queue file left by a
native connector could still hold records that were not delivered, and the new
collector would not send them.
