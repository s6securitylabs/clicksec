import mongoose from 'mongoose';

import { attachHistoricalFinding } from '@/controllers/caseHistoricalFinding';
import Alert, { AlertSource, AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Case from '@/models/case';
import DetectionExecution from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import {
  CASE_FINDING_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const uri = requireScratchMongoUri(
  'CLICKSEC_CASE_FINDING_TEST_MONGO_URI',
  CASE_FINDING_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
});
afterAll(async () => {
  try {
    if (mongoose.connection.readyState === 1)
      await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

it('persists the evaluated correlation candidates after a current rule edit and history deletion', async () => {
  const team = new mongoose.Types.ObjectId();
  const actor = new mongoose.Types.ObjectId();
  const sourceId = new mongoose.Types.ObjectId();
  const correlation = {
    shape: 'ordered-pair.v1' as const,
    withinMinutes: 5,
    entityExpression: 'actor',
    secondWhere: 'action:"login-success"',
    secondWhereLanguage: 'lucene' as const,
  };
  const alert = await Alert.create({
    team,
    name: 'Original rule',
    source: AlertSource.SAVED_SEARCH,
    savedSearch: new mongoose.Types.ObjectId(),
    interval: '1m',
    threshold: 0,
    thresholdType: 'above',
    channel: { type: null },
    version: 3,
    correlation,
  });
  const from = new Date('2026-10-07T10:00:00Z');
  const to = new Date(from.getTime() + 60000);
  const snapshot = {
    rule: detectionSnapshotFromDocument(alert),
    query: {
      where: "action = 'failed-login'",
      whereLanguage: 'sql' as const,
      filters: [{ type: 'sql', condition: "ServiceName = 'security'" }],
      configuration: {
        select: "Body AS action, LogAttributes['user.id'] AS actor",
      },
    },
    source: {
      sourceId: sourceId.toString(),
      connectionId: new mongoose.Types.ObjectId().toString(),
      databaseName: 'owned_original',
      tableName: 'otel_logs',
      kind: 'log',
      configuration: { timestampValueExpression: 'Timestamp' },
    },
  };
  const execution = await DetectionExecution.create({
    _id: `${team}:${alert.id}:${to.toISOString()}`,
    team,
    alert: alert._id,
    ruleVersion: 3,
    snapshot,
    dateRange: [from, to],
    windowStart: to,
    token: 'owned-token',
    status: 'completed',
  });
  const history = await AlertHistory.create({
    team,
    alert: alert._id,
    executionId: execution.id,
    ruleVersion: 3,
    findingSnapshot: snapshot,
    createdAt: to,
    state: AlertState.ALERT,
    counts: 1,
    group: 'entity:alice',
    fired: true,
  });
  const investigation = await Case.create({
    team,
    name: 'Owned investigation',
    createdBy: actor,
  });
  await Alert.updateOne(
    { _id: alert._id },
    {
      $set: {
        version: 4,
        correlation: {
          ...correlation,
          entityExpression: 'replacement',
          secondWhere: 'action:"replacement"',
          withinMinutes: 60,
        },
      },
    },
  );
  const attached = await attachHistoricalFinding(
    team.toString(),
    investigation.id,
    history.id,
    actor.toString(),
  );
  const finding = attached.toObject().findings?.[0];
  expect(finding?.correlationContext).toMatchObject({
    ...correlation,
    entityValue: 'alice',
    first: {
      from: from.getTime() - 5 * 60000,
      to: to.getTime(),
      where: snapshot.query.where,
      whereLanguage: 'sql',
      select: snapshot.query.configuration.select,
    },
    second: {
      from: from.getTime(),
      to: to.getTime(),
      where: correlation.secondWhere,
      whereLanguage: 'lucene',
      select: snapshot.query.configuration.select,
    },
  });
  expect(finding?.sourceSnapshot?.timestampValueExpression).toBe('Timestamp');
  expect(finding?.correlationContext?.first.filters).toContain(
    "toString(actor) = 'alice'",
  );
  const endCondition = `toUnixTimestamp64Nano(Timestamp) < ${BigInt(to.getTime()) * 1000000n}`;
  for (const context of [
    finding?.correlationContext?.first,
    finding?.correlationContext?.second,
  ])
    expect(JSON.parse(context?.filters ?? '[]')).toContainEqual({
      type: 'sql',
      condition: endCondition,
    });
  await attachHistoricalFinding(
    team.toString(),
    investigation.id,
    history.id,
    actor.toString(),
  );
  await AlertHistory.deleteOne({ _id: history._id });
  await DetectionExecution.deleteOne({ _id: execution._id });
  const retained = await Case.findOne({ _id: investigation._id, team }).lean();
  expect(retained?.findings).toHaveLength(1);
  expect(retained?.findings?.[0]?.correlationContext).toEqual(
    finding?.correlationContext,
  );
});
