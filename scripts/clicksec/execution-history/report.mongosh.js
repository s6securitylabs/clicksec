/* global db */
// Report how much detection execution history is stored. Read only.
//
// Prints counts and sizes, never record contents. It reads whole records only
// for a sample of 200, a few dozen per detection to find version changes, and
// those linked to a case. Everything else comes from indexes and collection
// statistics. Every read stops after 60 seconds.
//
//   docker exec -i DB_CONTAINER mongosh --quiet DATABASE --file /dev/stdin \
//     < scripts/clicksec/execution-history/report.mongosh.js
//
// See docs/clicksec/execution-history.md for how to read the result.
(() => {
  const options = { maxTimeMS: 60000 };
  db.getMongo().setReadPref('secondaryPreferred');
  const executions = db.getCollection('detectionexecutions');
  const cases = db.getCollection('cases');
  const present = new Set(db.getCollectionNames());

  const sizes = name => {
    if (!present.has(name)) return { present: false };
    const { storageStats: s } = db
      .getCollection(name)
      .aggregate([{ $collStats: { storageStats: {} } }], options)
      .toArray()[0];
    return {
      records: s.count,
      uncompressedBytes: s.size,
      averageRecordBytes: s.count ? Math.round(s.size / s.count) : 0,
      onDiskBytes: s.storageSize,
      reusableOnDiskBytes:
        s.wiredTiger?.['block-manager']?.['file bytes available for reuse'] ??
        null,
      indexBytes: s.totalIndexSize,
      indexes: s.indexSizes,
    };
  };

  const result = {
    at: new Date().toISOString(),
    mongodb: db.version(),
    executions: sizes('detectionexecutions'),
    ruleSnapshots: sizes('detectionrulesnapshots'),
    alertHistories: sizes('alerthistories'),
  };
  if (!present.has('detectionexecutions')) {
    print(JSON.stringify(result, null, 2));
    return;
  }

  const indexes = new Set(executions.getIndexes().map(index => index.name));
  const statusIndex = 'team_1_alert_1_status_1';
  const windowIndex = 'team_1_alert_1_windowStart_-1';
  const count = (match, hint) =>
    executions
      .aggregate(
        [
          { $match: match },
          { $project: { _id: 0, [Object.keys(match)[0]]: 1 } },
          { $group: { _id: null, n: { $sum: 1 } } },
        ],
        { ...options, hint },
      )
      .toArray()[0]?.n ?? 0;

  // One pass over an index that holds every record's status.
  if (indexes.has(statusIndex)) {
    const byStatus = Object.fromEntries(
      executions
        .aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }], {
          ...options,
          hint: statusIndex,
        })
        .toArray()
        .map(({ _id, n }) => [_id, n]),
    );
    result.byStatus = byStatus;
    result.held = byStatus.needs_reconciliation ?? 0;
    result.unfinished = (byStatus.evaluating ?? 0) + (byStatus.persisting ?? 0);
  } else result.byStatus = `not counted: index ${statusIndex} is missing`;

  // Without this index the release that sets expiry dates has never run here,
  // so no record has one and nothing is being removed.
  const total = result.executions.records;
  const withExpiry = indexes.has('expiresAt_1')
    ? count({ expiresAt: { $gte: new Date(0) } }, 'expiresAt_1')
    : 0;
  result.expiry = {
    indexPresent: indexes.has('expiresAt_1'),
    withExpiryDate: withExpiry,
    withoutExpiryDate: total - withExpiry,
  };
  result.usingSharedSnapshot = indexes.has('snapshotId_1')
    ? count({ snapshotId: { $exists: true } }, 'snapshotId_1')
    : 0;

  const linkedIds = present.has('cases')
    ? cases
        .aggregate(
          [
            { $unwind: '$findings' },
            { $match: { 'findings.executionId': { $type: 'string' } } },
            { $group: { _id: '$findings.executionId' } },
          ],
          options,
        )
        .toArray()
        .map(({ _id }) => _id)
    : [];
  const linked = { inCases: linkedIds.length, stillStored: 0, willExpire: 0 };
  for (let i = 0; i < linkedIds.length; i += 500)
    executions
      .find(
        { _id: { $in: linkedIds.slice(i, i + 500) } },
        { _id: 1, expiresAt: 1 },
      )
      .maxTimeMS(options.maxTimeMS)
      .forEach(run => {
        linked.stillStored++;
        // Should be 0. Anything else was linked before links were protected.
        if (run.expiresAt) linked.willExpire++;
      });
  result.linkedToCase = linked;

  // A detection's version only goes up, so halving the time range finds every
  // change of version without reading each record.
  if (indexes.has(windowIndex)) {
    const detections = executions
      .aggregate([{ $group: { _id: { team: '$team', alert: '$alert' } } }], {
        ...options,
        hint: windowIndex,
      })
      .toArray();
    let versions = 0;
    let reads = 0;
    for (const { _id: scope } of detections) {
      const first = (range, direction) => {
        reads++;
        return executions
          .find(range ? { ...scope, windowStart: range } : scope, {
            _id: 0,
            ruleVersion: 1,
            windowStart: 1,
          })
          .sort({ windowStart: direction })
          .hint(windowIndex)
          .limit(1)
          .maxTimeMS(options.maxTimeMS)
          .toArray()[0];
      };
      const seen = new Set();
      const visit = (low, high) => {
        seen.add(low.ruleVersion);
        seen.add(high.ruleVersion);
        if (low.ruleVersion === high.ruleVersion) return;
        const from = low.windowStart.getTime();
        const middle = new Date(
          from + Math.floor((high.windowStart.getTime() - from) / 2),
        );
        const before = first({ $gt: low.windowStart, $lte: middle }, -1);
        const after = first({ $gt: middle, $lt: high.windowStart }, 1);
        visitPair(low, before ?? low);
        visitPair(before ?? low, after ?? high);
        visitPair(after ?? high, high);
      };
      // Neighbouring records have nothing between them left to look at.
      const visitPair = (low, high) => {
        seen.add(low.ruleVersion);
        seen.add(high.ruleVersion);
        if (
          low.ruleVersion !== high.ruleVersion &&
          first({ $gt: low.windowStart, $lt: high.windowStart }, 1)
        )
          visit(low, high);
      };
      const oldest = first(null, 1);
      const newest = first(null, -1);
      if (oldest && newest) visitPair(oldest, newest);
      versions += seen.size;
    }
    result.distinctRuleVersions = {
      detections: detections.length,
      versions,
      singleRecordReads: reads,
    };
  } else
    result.distinctRuleVersions = `not counted: index ${windowIndex} is missing`;

  result.sample =
    executions
      .aggregate(
        [
          { $sample: { size: 200 } },
          {
            $group: {
              _id: null,
              records: { $sum: 1 },
              averageRecordBytes: { $avg: { $bsonSize: '$$ROOT' } },
              averageEmbeddedSnapshotBytes: {
                $avg: {
                  $cond: [
                    { $eq: [{ $type: '$snapshot' }, 'object'] },
                    { $bsonSize: '$snapshot' },
                    0,
                  ],
                },
              },
            },
          },
          { $project: { _id: 0 } },
        ],
        options,
      )
      .toArray()[0] ?? null;
  print(JSON.stringify(result, null, 2));
})();
