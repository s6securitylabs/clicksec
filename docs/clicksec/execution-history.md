# Detection execution history

Every time a detection is evaluated, ClickSec stores an execution record. It
holds the window that was checked, the outcome, any notifications and the
findings. This page explains what is kept, for how long, where, and how to check
and clean up an existing installation. It covers issue #71.

## What is stored

| Collection                 | Holds                                                     | Kept for                                                 |
| -------------------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| `detectionexecutions`      | One record for each evaluated window                      | 31 days after it finishes, unless a case is linked to it |
| `detectionrulesnapshots`   | The rule, query and Source an execution used, stored once | Until no execution refers to it                          |
| `detectionexecutionleases` | Which worker is evaluating a detection now                | Until the evaluation ends                                |
| `alerthistories`           | The findings people see                                   | 30 days                                                  |

Held and unfinished executions have no expiry date and are never removed. An
unfinished one does not stay that way: see the next section.

## Checks that stop before they finish

A worker holds a lease of five minutes while it evaluates a detection, and
renews it at each step. If ClickSec restarts, or the check ends without
recording a result, the execution must still be closed so that it can expire.

| When the check stopped                                                                     | What happens to it                                                                           |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Before it had results or reserved a notification                                           | Marked `failed`, with the reason, and expires after 31 days                                  |
| In a release that sent during the check: after it had results, but before any notification | As before: closed as `reconciled`. The results are saved if the detection has no destination |
| In a release that sent during the check: after it reserved a notification                  | As before: held for review. Nothing is sent a second time                                    |

A check now saves its results and its messages in one transaction and sends
nothing itself, so only the first row applies to new checks. See
[How an alert sends its messages](alert-messages.md).

- **Who closes it.** The worker does, if it is still running. Otherwise the next
  check of that detection does, once the lease has run out. The alert task also
  looks for leases that have run out, because a detection that was disabled or
  deleted has no next check.
- **A check in progress is safe.** Only an expired lease is taken over. A worker
  whose lease has expired can no longer save results or send anything, even if
  it is still running.
- **The window is not lost.** `failed` lets the same window be evaluated again.
  Otherwise the next check starts from the last saved finding, as it does after
  a failed query, within the usual limits on how far back it looks.

### Where the old stuck records came from

On 24 December 2026 the live database held 3,596 records marked `evaluating`.

- **28 October to 17 November (3,589 records).** When a query failed, the code
  of that time showed the error on the detection and released the lease, but
  never closed the execution. Every failed check left one behind. Commit
  `854901e1`, made at 02:13 UTC on 17 November, records failures properly. The
  live image was built at 04:56 UTC that day and the records stop then, so it
  very likely contained that commit. We cannot confirm that from the image. The
  same change reached this branch as `5c09e5aa` on 22 December.
- **22 and 23 December (seven records).** The newest came one second after a
  release began, which fits a check stopped by a restart. The other six are not
  matched to a release.

They do no harm to detection. Nothing waits for them, and only held executions
stop later checks. They take some space, never expire, and show as "evaluating"
in a detection's history if they are among its latest 50.

## Shared rule snapshots

Each execution used to carry a full copy of the rule it evaluated. Now it
carries `snapshotId`, which points to one shared copy.

**The rule version alone is not enough to identify a snapshot.** Some of what a
detection evaluates can change while its rule version stays the same:

- the saved search or dashboard tile that holds its query
- the Source it reads, including the table, connection and column names
- alert settings saved together with a dashboard

Nothing in the snapshot changes from one run to the next by itself. The window,
state, results and errors were always stored outside it. So the id is a SHA-256
hash of the team, the detection, the rule version and the content. Usually that
gives one snapshot for each rule version. If someone edits the saved search,
there is a second one for the same version, and older executions still show the
query they really ran.

How it behaves:

- **Saving.** The snapshot and the execution are written in one transaction. If
  either fails, neither is saved.
- **Two workers at once.** They work out the same id. MongoDB lets one write it,
  and the other tries again and finds it.
- **Never changed.** The model refuses updates to the content. Reading works out
  the hash again, so a record changed some other way is treated as missing. We
  never show the current rule in its place.
- **Teams.** The team is part of the hash, and every read also filters by team,
  detection and rule version.
- **Retries.** A retried window keeps its first snapshot. If the query has been
  edited since, the window is held for review, as before. That comparison now
  ignores the order of keys and otherwise checks the same content.

### Removing snapshots

A snapshot has a `reviewAt` date about 32 days after it was last used. When that
passes, the alert task checks whether any execution still refers to it. If one
does, it looks again a day later. If none does, it deletes the snapshot.

An expiry index would not be safe here, because it cannot see that a held or
case-linked execution still needs the record. A new execution moves `reviewAt`
in its own transaction, so MongoDB will not let a snapshot be deleted at the
moment something starts using it.

## Executions linked to a case

Linking a finding to a case removes the execution's expiry date and records the
case in `caseIds`, in the same transaction that updates the case. If the
execution has already been removed, nothing is linked and the person sees an
error. An execution that is reconciled or retried after being linked stays kept.

Deleting a case releases its executions. Each finished one gets a new 31-day
expiry date once no other case is linked to it.

## Older records

Records written before this change still carry their own snapshot. They work
everywhere the new ones do. Upgrading does not rewrite or delete any of them.

Two groups need attention on an existing installation:

- **Records with no expiry date.** They stay until someone runs the clean-up
  below.
- **Records linked to a case before this change that already have an expiry
  date.** Only a release that contained commit `7873d405` but not this change
  could create these. The report shows them as `linkedToCase.willExpire`. The
  case itself keeps its copy of the rule, query and measured values either way.

The first start after the upgrade builds two small indexes, `snapshotId_1` on
executions and `team_1_findings.executionId_1` on cases. Building the first one
reads the whole executions collection once, so do it at a quiet time.

## Does long-term history belong in ClickHouse?

**Decision: no. Keep it all in the transactional database.**

- **There is no long-term history to move.** Executions are kept for 31 days.
  What must last longer is held for review or linked to a case, and that is a
  small number of records.
- **These records change.** A finished execution can be retried, reconciled, or
  linked to a case. Each of those must happen in one transaction with the case,
  the detection or the findings. ClickHouse is made for data that is written
  once and cannot take part in that transaction.
- **Size was the reason to consider it,** and sharing snapshots and expiring
  records deals with that.
- **A second store costs something.** It would need its own team separation,
  backup, retention and recovery, plus a way to agree with the first store.

Look at this again if someone needs evaluation trends over many months. The
right shape then is a small, append-only summary of each finished execution,
copied to ClickHouse. The records described here would stay where they are.

### Moving to PostgreSQL (#29)

The design carries over directly:

- `detection_rule_snapshots`, with the hash as its primary key and the content
  as `jsonb`. The hash sorts keys first, so it does not matter that `jsonb`
  changes their order. `scheduleStartAt` must be read back as a date.
- `detection_executions.snapshot_id` as a foreign key with `ON DELETE RESTRICT`.
  The database then enforces what the review step checks today.
- `caseIds` becomes a table that links cases to executions.
- PostgreSQL has no expiry index, so a scheduled job must delete executions
  whose `expires_at` has passed. It can remove unused snapshots at the same
  time.
- An import can turn older records into the new form by working out the same
  hash and inserting each snapshot once.

## Sizes

Measured on MongoDB 5.0.32 with its default compression:

|                             | Before   | After    | Change |
| --------------------------- | -------- | -------- | ------ |
| One execution, uncompressed | 6,757 B  | 2,828 B  | -58%   |
| One execution, on disk      | 728 B    | 402 B    | -45%   |
| 1.2 million, uncompressed   | 7.55 GiB | 3.16 GiB | -58%   |
| 1.2 million, on disk        | 833 MiB  | 460 MiB  | -45%   |
| 1.2 million, indexes        | 155 MiB  | 179 MiB  | +16%   |

The shared snapshots for those records add 0.4 MiB. The indexes grow because of
the new one that finds executions by snapshot.

**Method.** The real evaluation code made one execution from a saved search
detection. Its snapshot was 3,999 bytes. We copied it to stand for 28 detections
checked every minute, with three rule versions each, and varied the ids, times,
tokens and counts. We measured 100,000 and 300,000 records in each form. Three
times the records took 3.00 to 3.01 times the disk space, so the figures for 1.2
million are the 300,000 results multiplied by four.

**How close this is to production.** We gave each execution 13 findings so that
the average record would match production, which held 1,211,867 records in 7.5
GiB. Production used more disk space than our "before" figure, 1.1 GiB, probably
because its records are more varied. So expect the uncompressed saving to carry
over better than the exact disk figures. Each execution saves about the size of
its snapshot, whatever else it holds.

This compares equal numbers of records. The 31-day expiry limits how many there
are. Existing records keep their size until they are removed.

## Check a live installation

`report.mongosh.js` only reads. It prints counts and sizes, never contents.

```sh
docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
  < scripts/clicksec/execution-history/report.mongosh.js
```

It uses indexes and collection statistics, so it does not read the whole
collection. Every read stops after 60 seconds. It works before and after the
upgrade. The main results are:

| Result                     | Meaning                                                         |
| -------------------------- | --------------------------------------------------------------- |
| `executions`               | Record count, size uncompressed, on disk and in indexes         |
| `held`, `unfinished`       | Records that never expire                                       |
| `expiry.withoutExpiryDate` | Records with no expiry date, including held and unfinished ones |
| `linkedToCase.stillStored` | Executions that a case refers to and that still exist           |
| `linkedToCase.willExpire`  | Of those, the ones that would still expire. This should be 0    |
| `distinctRuleVersions`     | Different rule versions, counted for each detection             |
| `usingSharedSnapshot`      | Records in the new form                                         |

`distinctRuleVersions` relies on a detection's version only ever going up. It
does not count saved search or Source edits. After the upgrade, compare it with
`ruleSnapshots.records`, which does. The total record count comes from MongoDB's
own statistics, which can be slightly off after a crash.

## Remove old records

`remove-old.mongosh.js` handles finished records with no expiry date. **It only
reports unless told to delete. Deleting needs the owner's approval and a backup
first. Nothing runs it automatically.**

```sh
# Report only
docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
  < scripts/clicksec/execution-history/remove-old.mongosh.js

# Delete, after approval
docker exec -i -e DELETE_OLD_EXECUTIONS=yes DB_CONTAINER \
  mongosh --quiet DATABASE --file /dev/stdin \
  < scripts/clicksec/execution-history/remove-old.mongosh.js
```

It skips records that have an expiry date, are held or unfinished, are linked to
a case, changed in the last 31 days, or still have a listed finding. It checks
again as it deletes, so a record that changes in between is left alone.

It looks at 500 records at a time and rests for 200 ms between steps. Unlike the
report script, it reads every record, even when only reporting. For 1.2 million
records the rests alone take about 8 minutes. You can stop it and start it
again. `BATCH_SIZE`, `PAUSE_MS`, `MAX_DELETE` and `OLDER_THAN_DAYS` change the
pace; a first run with `MAX_DELETE=1000` is a good start.

MongoDB reuses the freed space but does not give it back to the disk. That needs
a separate `compact`, which is not part of this script.

## Close old stuck records

New versions close interrupted checks themselves, but only while a lease shows
that one was interrupted. Older stuck records have no lease, so
`close-stuck.mongosh.js` closes those. **It only reports unless told to close
them. Closing needs the owner's approval and a backup first. Nothing runs it
automatically.**

```sh
# Report only
docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
  < scripts/clicksec/execution-history/close-stuck.mongosh.js

# Close, after approval
docker exec -i -e CLOSE_STUCK_EXECUTIONS=yes DB_CONTAINER \
  mongosh --quiet DATABASE --file /dev/stdin \
  < scripts/clicksec/execution-history/close-stuck.mongosh.js
```

It marks each one `failed`, says why, and gives it an expiry date 31 days later.
It deletes nothing and does not run any check again. It skips records that are
held, linked to a case, being worked on, have results or notification receipts,
or changed in the last 24 hours. It checks again as it writes, so a record that
a worker takes in between is left alone.

It handles 100 records at a time and rests for 200 ms after each step that
changes something. `BATCH_SIZE`, `PAUSE_MS`, `MAX_CLOSE` and `OLDER_THAN_HOURS`
change this. A first run with `MAX_CLOSE=10` is a good start. Run it once the
release that closes interrupted checks is live, so no new ones appear.

## Going back to an earlier release

An earlier release does not know about shared snapshots. We ran its code
(`8e704e71`) against new records to see what happens:

| After going back                                                    | Result                                            |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| Evaluate the next window when nothing is held                       | Works. New records carry their own snapshot again |
| Show the execution list and findings                                | Works. That release never reads the snapshot here |
| Evaluate after an interrupted window, or one held with nothing sent | Fails, so **that detection stops evaluating**     |
| Reconcile a held execution                                          | Fails, so the hold cannot be cleared              |
| Retry a window that failed                                          | Fails until its window has passed                 |
| Link a finding from a new record to a case                          | Fails with an error. The case is not changed      |

No data is lost, and returning to the newer release fixes all of it. To avoid
the failures, prepare the records first:

1. Stop the app and the alert worker.
2. Run `prepare-rollback.mongosh.js`. It reports how many records need their
   snapshot put back.
3. Run it again with `-e WRITE=yes`. This covers held, unfinished and failed
   executions. Add `-e FINISHED_TOO=yes` to cover finished ones too, so their
   findings can still be linked to a case. That uses the space again.
4. Start the earlier release.

With both settings, every row in the table worked. Records already linked to a
case stay kept, with one exception: the earlier release gives an execution an
expiry date if it is reconciled there, even when a case is linked to it. The
newer release can read all of these records when you return to it.
