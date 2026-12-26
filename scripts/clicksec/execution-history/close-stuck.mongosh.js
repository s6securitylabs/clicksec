/* global db, sleep */
// Close detection checks that stopped before they recorded a result and were
// left as "evaluating" by an earlier release. It only reports unless told to
// close them.
//
// Changing production data needs the owner's approval. Nothing runs this
// script automatically, and nothing should.
//
//   Report:
//     docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
//       < scripts/clicksec/execution-history/close-stuck.mongosh.js
//   Close, after approval and a backup:
//     docker exec -i -e CLOSE_STUCK_EXECUTIONS=yes DB_CONTAINER \
//       mongosh --quiet DATABASE --file /dev/stdin \
//       < scripts/clicksec/execution-history/close-stuck.mongosh.js
//
// Optional settings, passed with -e in the same way:
//   OLDER_THAN_HOURS  only records unchanged for this long (default 24,
//                     minimum 1)
//   BATCH_SIZE        records handled in one step (default 100, at most 500)
//   PAUSE_MS          rest between steps (default 200)
//   MAX_CLOSE         stop after this many (default: no limit)
//
// A closed record is marked "failed" with a reason and expires 31 days later.
// Nothing is deleted here, and no check is run again. It is safe to stop and
// start again. See docs/clicksec/execution-history.md.
(() => {
  const setting = (name, fallback, min, max) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const flag = process.env.CLOSE_STUCK_EXECUTIONS;
  if (flag !== undefined && flag !== '' && flag !== 'yes')
    throw new Error('CLOSE_STUCK_EXECUTIONS must be "yes" or left out');
  const closing = flag === 'yes';
  const hours = setting('OLDER_THAN_HOURS', 24, 1, 87600);
  const batchSize = setting('BATCH_SIZE', 100, 1, 500);
  const pause = setting('PAUSE_MS', 200, 0, 60000);
  const maxClose = setting('MAX_CLOSE', Infinity, 1, 1e9);

  const executions = db.getCollection('detectionexecutions');
  const leases = db.getCollection('detectionexecutionleases');
  const cases = db.getCollection('cases');
  const statusIndex = 'team_1_alert_1_status_1';
  const cutoff = new Date(Date.now() - hours * 3600000);
  const result = {
    mode: closing ? 'close' : 'report only, nothing was changed',
    unchangedSince: cutoff.toISOString(),
    lookedAt: 0,
    canBeClosed: 0,
    closed: 0,
    skipped: {
      held: 0,
      beingWorkedOn: 0,
      linkedToCase: 0,
      hasResultsOrReceipts: 0,
      tooRecent: 0,
    },
  };

  /** Why a record must be left alone, or null if nothing about it says so. */
  const reasonToLeave = run => {
    const receipts = run.notifications ?? [];
    if (
      run.status === 'needs_reconciliation' ||
      receipts.some(receipt => receipt.status === 'uncertain')
    )
      return 'held';
    if (run.caseIds?.length) return 'linkedToCase';
    if (run.status !== 'evaluating' || receipts.length || run.histories?.length)
      return 'hasResultsOrReceipts';
    if (!(run.updatedAt instanceof Date) || run.updatedAt >= cutoff)
      return 'tooRecent';
    return null;
  };

  // The index lists every detection, and finds its unfinished records without
  // reading the finished ones.
  const detections = executions
    .aggregate([{ $group: { _id: { team: '$team', alert: '$alert' } } }], {
      hint: statusIndex,
      maxTimeMS: 60000,
    })
    .toArray();
  const ids = detections.flatMap(({ _id }) =>
    executions
      .find(
        {
          ..._id,
          status: { $in: ['evaluating', 'persisting', 'needs_reconciliation'] },
        },
        { _id: 1 },
      )
      .hint(statusIndex)
      .maxTimeMS(60000)
      .toArray()
      .map(run => run._id),
  );

  for (let i = 0; i < ids.length && result.canBeClosed < maxClose; ) {
    const step = ids.slice(i, i + batchSize);
    i += step.length;
    const runs = executions
      .find(
        { _id: { $in: step } },
        {
          status: 1,
          token: 1,
          version: 1,
          caseIds: 1,
          updatedAt: 1,
          'notifications.status': 1,
          'histories.state': 1,
        },
      )
      .toArray();
    result.lookedAt += runs.length;
    // Read these each time, so a check or case that started during the run
    // counts. Any lease at all means the app will deal with the record.
    const working = new Set(leases.distinct('executionId'));
    const linked = new Set(
      cases
        .find(
          { 'findings.executionId': { $in: step } },
          { _id: 0, 'findings.executionId': 1 },
        )
        .toArray()
        .flatMap(row => row.findings.map(finding => finding.executionId)),
    );
    const close = [];
    for (const run of runs) {
      const reason =
        reasonToLeave(run) ??
        (working.has(run._id)
          ? 'beingWorkedOn'
          : linked.has(run._id)
            ? 'linkedToCase'
            : null);
      if (reason) result.skipped[reason]++;
      else if (result.canBeClosed < maxClose) {
        result.canBeClosed++;
        close.push(run);
      }
    }
    if (!closing || !close.length) continue;

    const now = new Date();
    const errors = [
      {
        timestamp: now,
        type: 'UNKNOWN',
        message:
          'This check did not finish and was closed later by a clean-up. It saved no findings and sent nothing.',
      },
    ];
    result.closed += executions.bulkWrite(
      close.map(run => ({
        updateOne: {
          // Say it all again. A worker that takes the record changes its
          // token, so a record that changed since it was read is left.
          filter: {
            _id: run._id,
            status: 'evaluating',
            token: run.token,
            version: run.version,
            updatedAt: run.updatedAt,
            'notifications.0': { $exists: false },
            'histories.0': { $exists: false },
            'caseIds.0': { $exists: false },
          },
          update: {
            $set: {
              status: 'failed',
              finishedAt: now,
              evaluationErrors: errors,
              lastFailure: { at: now, errors },
              expiresAt: new Date(now.getTime() + 31 * 86400000),
              updatedAt: now,
            },
            $inc: { version: 1, failureCount: 1 },
          },
        },
      })),
      { ordered: false, writeConcern: { w: 'majority' } },
    ).modifiedCount;
    if (pause) sleep(pause);
  }
  print(JSON.stringify(result, null, 2));
})();
