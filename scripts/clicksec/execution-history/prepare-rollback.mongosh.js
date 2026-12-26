/* global db */
// Before going back to a release that does not know about shared rule
// snapshots, put the snapshot back inside the executions that release will
// need to change: held and unfinished ones. It only reports unless told to
// write. Stop the alert worker and the app first.
//
//   docker exec -i [-e WRITE=yes] [-e FINISHED_TOO=yes] DB_CONTAINER \
//     mongosh --quiet DATABASE --file /dev/stdin \
//     < scripts/clicksec/execution-history/prepare-rollback.mongosh.js
//
// FINISHED_TOO=yes also restores finished executions, so their findings can be
// linked to a case after the rollback. That puts the space back too.
// See docs/clicksec/execution-history.md.
(() => {
  for (const name of ['WRITE', 'FINISHED_TOO'])
    if (![undefined, '', 'yes'].includes(process.env[name]))
      throw new Error(`${name} must be "yes" or left out`);
  const executions = db.getCollection('detectionexecutions');
  const snapshots = db.getCollection('detectionrulesnapshots');
  const match = {
    snapshotId: { $exists: true },
    snapshot: { $exists: false },
    ...(process.env.FINISHED_TOO !== 'yes' && {
      status: { $nin: ['completed', 'reconciled'] },
    }),
  };
  const result = {
    mode: process.env.WRITE === 'yes' ? 'write' : 'report only',
    needSnapshot: 0,
    restored: 0,
    snapshotMissing: 0,
  };
  for (const { _id, n } of executions.aggregate([
    { $match: match },
    { $group: { _id: '$snapshotId', n: { $sum: 1 } } },
  ])) {
    result.needSnapshot += n;
    const stored = snapshots.findOne({ _id });
    if (!stored) result.snapshotMissing += n;
    else if (process.env.WRITE === 'yes')
      result.restored += executions.updateMany(
        { ...match, snapshotId: _id },
        // A pipeline, so that dollar signs in a stored query stay plain text.
        [{ $set: { snapshot: { $literal: stored.snapshot } } }],
        { writeConcern: { w: 'majority' } },
      ).modifiedCount;
  }
  print(JSON.stringify(result, null, 2));
})();
