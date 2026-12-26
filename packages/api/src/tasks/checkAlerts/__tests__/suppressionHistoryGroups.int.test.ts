import mongoose from 'mongoose';

import Alert, { AlertState, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import SuppressionRule from '@/models/suppressionRule';
import { commitExecutionHistories } from '@/tasks/checkAlerts/executionHistoryCommit';
import { findSuppressedGroups } from '@/tasks/checkAlerts/suppressionService';
import {
  requireScratchMongoUri,
  SUPPRESSION_DATABASE,
} from '@/testSupport/scratchDatabases';

const databaseName = SUPPRESSION_DATABASE;
// Recent, because MongoDB deletes findings older than 30 days by itself.
const now = new Date(Math.floor(Date.now() / 60_000) * 60_000);

const uri = requireScratchMongoUri(
  'CLICKSEC_SUPPRESSION_TEST_MONGO_URI',
  SUPPRESSION_DATABASE,
);
beforeAll(async () => {
  const inspection = await mongoose.createConnection(uri).asPromise();
  try {
    if (
      inspection.name !== databaseName ||
      !inspection.db ||
      (await inspection.db.listCollections().toArray()).length !== 0
    )
      throw new Error('Owned empty suppression MongoDB fixture required');
  } finally {
    await inspection.close();
  }
  await mongoose.connect(uri);
  await Promise.all([
    Alert.init(),
    AlertHistory.init(),
    DetectionExecution.init(),
    SuppressionRule.init(),
  ]);
});

afterAll(async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      if (mongoose.connection.name !== databaseName)
        throw new Error('Owned suppression MongoDB cleanup refused');
      await mongoose.connection.dropDatabase();
    }
  } finally {
    await mongoose.disconnect();
  }
});

/** How a rule treats one group at the moment. */
async function decisionFor({
  group,
  ...question
}: {
  teamId: string;
  alertId: string;
  group: string;
  now: Date;
}) {
  return (await findSuppressedGroups({ ...question, groups: [group] })).get(
    group,
  );
}

async function setup() {
  const team = new mongoose.Types.ObjectId();
  const alert = await Alert.create({
    team,
    name: 'Owned ungrouped notification',
    version: 1,
    enabled: true,
    interval: '1m',
    threshold: 1,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
  });
  await SuppressionRule.create({
    team,
    alert: alert._id,
    name: 'Bounded repeat',
    enabled: true,
    windowMinutes: 2,
  });
  return { alert, team };
}

it('suppresses the actual durable empty-group history and expires without suppressed windows rearming it', async () => {
  const { alert, team } = await setup();
  const deliveredAt = new Date(now.getTime() - 60000);
  const run = await DetectionExecution.create({
    _id: `${team}:${alert.id}:${deliveredAt.toISOString()}`,
    team,
    alert: alert._id,
    ruleVersion: 1,
    windowStart: deliveredAt,
    dateRange: [new Date(deliveredAt.getTime() - 60000), deliveredAt],
    token: 'owned-suppression-token',
    status: 'completed',
    snapshot: {
      rule: detectionSnapshotFromDocument(alert),
      query: { where: 'true', whereLanguage: 'sql', filters: [] },
    },
    notifications: [
      {
        key: 'owned-acknowledged-notification',
        group: '',
        state: AlertState.ALERT,
        targetId: 'owned-target',
        status: 'acknowledged',
        reservedAt: deliveredAt,
        acknowledgedAt: deliveredAt,
      },
    ],
  });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      () =>
        commitExecutionHistories(
          run.toObject(),
          [
            {
              alert: alert._id,
              createdAt: deliveredAt,
              state: AlertState.ALERT,
              counts: 1,
              lastValues: [{ count: 1, startTime: deliveredAt }],
            },
          ],
          [],
          session,
        ),
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
  expect(
    await AlertHistory.findOne({ executionId: run.id }).lean(),
  ).toMatchObject({
    group: '',
    fired: true,
  });
  const input = {
    teamId: team.toString(),
    alertId: alert.id,
    group: '',
  };
  expect(await decisionFor({ ...input, now })).toMatchObject({
    suppress: true,
    reason: 'within_window',
    until: new Date(deliveredAt.getTime() + 120000),
  });
  await AlertHistory.create({
    team,
    alert: alert._id,
    group: '',
    createdAt: now,
    state: AlertState.ALERT,
    fired: true,
    suppressed: true,
  });
  expect(
    await decisionFor({
      ...input,
      now: new Date(now.getTime() + 60000),
    }),
  ).toBeUndefined();
});

it.each(['missing', 'null'] as const)(
  'preserves legacy %s no-group history without using a named-group anchor',
  async legacy => {
    const { alert, team } = await setup();
    await AlertHistory.create({
      alert: alert._id,
      createdAt: new Date(now.getTime() - 60000),
      state: AlertState.ALERT,
      fired: true,
      ...(legacy === 'null' && { group: null }),
    });
    await AlertHistory.create({
      team,
      alert: alert._id,
      createdAt: now,
      state: AlertState.ALERT,
      fired: true,
      group: 'entity:alice',
    });
    expect(
      await decisionFor({
        teamId: team.toString(),
        alertId: alert.id,
        group: '',
        now,
      }),
    ).toMatchObject({ suppress: true, until: new Date(now.getTime() + 60000) });
  },
);

it('keeps named groups and foreign team lookups exact', async () => {
  const { alert, team } = await setup();
  await AlertHistory.create({
    team,
    alert: alert._id,
    createdAt: new Date(now.getTime() - 60000),
    state: AlertState.ALERT,
    fired: true,
    group: 'entity:alice',
  });
  const input = { alertId: alert.id, now };
  expect(
    await decisionFor({
      ...input,
      teamId: team.toString(),
      group: 'entity:alice',
    }),
  ).toMatchObject({ suppress: true });
  expect(
    await decisionFor({
      ...input,
      teamId: team.toString(),
      group: 'entity:bob',
    }),
  ).toBeUndefined();
  expect(
    await decisionFor({
      ...input,
      teamId: new mongoose.Types.ObjectId().toString(),
      group: 'entity:alice',
    }),
  ).toBeUndefined();
});
