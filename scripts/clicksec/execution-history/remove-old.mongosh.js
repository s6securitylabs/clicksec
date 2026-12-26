/* global db, sleep */
// Remove finished detection executions that were stored before executions had
// an expiry date. It only reports unless told to delete.
//
// Deleting production data needs the owner's approval. Nothing runs this
// script automatically, and nothing should.
//
//   Report:
//     docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
//       < scripts/clicksec/execution-history/remove-old.mongosh.js
//   Delete, after approval and a backup:
//     docker exec -i -e DELETE_OLD_EXECUTIONS=yes DB_CONTAINER \
//       mongosh --quiet DATABASE --file /dev/stdin \
//       < scripts/clicksec/execution-history/remove-old.mongosh.js
//
// Optional settings, passed with -e in the same way:
//   OLDER_THAN_DAYS  only records unchanged for this long (default 31, the
//                    minimum, because findings are listed for 30 days)
//   BATCH_SIZE       records looked at in one step (default 500, at most 1000)
//   PAUSE_MS         rest between steps (default 200)
//   MAX_DELETE       stop after deleting this many (default: no limit)
//
// It is safe to stop and start again: it always begins with the oldest ids and
// finds what is left. See docs/clicksec/execution-history.md.
(() => {
  const setting = (name, fallback, min, max) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const flag = process.env.DELETE_OLD_EXECUTIONS;
  if (flag !== undefined && flag !== '' && flag !== 'yes')
    throw new Error('DELETE_OLD_EXECUTIONS must be "yes" or left out');
  const deleting = flag === 'yes';
  const days = setting('OLDER_THAN_DAYS', 31, 31, 3650);
  const batchSize = setting('BATCH_SIZE', 500, 1, 1000);
  const pause = setting('PAUSE_MS', 200, 0, 60000);
  const maxDelete = setting('MAX_DELETE', Infinity, 1, 1e9);

  const executions = db.getCollection('detectionexecutions');
  const cases = db.getCollection('cases');
  const histories = db.getCollection('alerthistories');
  const cutoff = new Date(Date.now() - days * 86400000);
  const finished = ['completed', 'failed', 'reconciled'];
  const result = {
    mode: deleting ? 'delete' : 'report only, nothing was deleted',
    unchangedSince: cutoff.toISOString(),
    lookedAt: 0,
    canBeRemoved: 0,
    canBeRemovedBytes: 0,
    deleted: 0,
    skipped: {
      hasExpiryDate: 0,
      held: 0,
      unfinished: 0,
      linkedToCase: 0,
      tooRecent: 0,
      findingStillListed: 0,
    },
  };

  /** Why a record must stay, or null if nothing about it says so. */
  const reasonToKeep = run => {
    if (run.expiresAt) return 'hasExpiryDate';
    if (
      run.status === 'needs_reconciliation' ||
      (run.notifications ?? []).some(n => n.status === 'uncertain')
    )
      return 'held';
    if (!finished.includes(run.status)) return 'unfinished';
    if (run.caseIds?.length) return 'linkedToCase';
    if (!(run.updatedAt instanceof Date) || run.updatedAt >= cutoff)
      return 'tooRecent';
    return null;
  };
  /** Remove from the set every id that the collection still refers to. */
  const spare = (ids, collection, field, reason) => {
    if (!ids.size) return;
    collection
      .find({ [field]: { $in: [...ids] } }, { _id: 0, [field]: 1 })
      .forEach(row => {
        const used = field.includes('.')
          ? row.findings.map(finding => finding.executionId)
          : [row.executionId];
        for (const id of used) if (ids.delete(id)) result.skipped[reason]++;
      });
  };

  let last = null;
  while (result.deleted < maxDelete) {
    const batch = executions
      .aggregate([
        ...(last === null ? [] : [{ $match: { _id: { $gt: last } } }]),
        { $sort: { _id: 1 } },
        { $limit: batchSize },
        {
          $project: {
            status: 1,
            expiresAt: 1,
            caseIds: 1,
            updatedAt: 1,
            'notifications.status': 1,
            bytes: { $bsonSize: '$$ROOT' },
          },
        },
      ])
      .toArray();
    if (!batch.length) break;
    last = batch[batch.length - 1]._id;
    result.lookedAt += batch.length;

    const bytes = new Map();
    for (const run of batch) {
      const reason = reasonToKeep(run);
      if (reason) result.skipped[reason]++;
      else bytes.set(run._id, run.bytes);
    }
    const ids = new Set(bytes.keys());
    // Read the cases each time, so one opened during a long run counts.
    spare(ids, cases, 'findings.executionId', 'linkedToCase');
    spare(ids, histories, 'executionId', 'findingStillListed');

    const remove = [...ids].slice(0, maxDelete - result.deleted);
    result.canBeRemoved += remove.length;
    for (const id of remove) result.canBeRemovedBytes += bytes.get(id);
    if (deleting && remove.length)
      // Say it all again, so a record that changed since it was read is left.
      result.deleted += executions.deleteMany(
        {
          _id: { $in: remove },
          expiresAt: { $exists: false },
          status: { $in: finished },
          'notifications.status': { $ne: 'uncertain' },
          'caseIds.0': { $exists: false },
          updatedAt: { $lt: cutoff },
        },
        { writeConcern: { w: 'majority' } },
      ).deletedCount;
    if (pause) sleep(pause);
  }
  print(JSON.stringify(result, null, 2));
})();
