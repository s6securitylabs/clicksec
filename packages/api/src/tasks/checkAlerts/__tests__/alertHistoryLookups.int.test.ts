import mongoose from 'mongoose';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import Alert, { AlertState, AlertThresholdType } from '@/models/alert';
import AlertHistory, { type IAlertHistory } from '@/models/alertHistory';
import DetectionExecution, {
  type IDetectionExecution,
} from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { latestFindings } from '@/routers/api/detectionExecutions';
import { commitExecutionHistories } from '@/tasks/checkAlerts/executionHistoryCommit';

const OTHER_RECORDS = 5000;
// Recent, because MongoDB deletes records older than 30 days by itself.
const start = Math.floor(Date.now() / 60_000 - OTHER_RECORDS - 10) * 60_000;
const minute = (n: number) => new Date(start + n * 60_000);

const team = new mongoose.Types.ObjectId();
let alertId: mongoose.Types.ObjectId;
let run: IDetectionExecution;

const historyOf = (extra: Partial<IAlertHistory> = {}): IAlertHistory => ({
  alert: alertId,
  createdAt: minute(OTHER_RECORDS),
  state: AlertState.ALERT,
  counts: 3,
  lastValues: [{ count: 3, startTime: minute(OTHER_RECORDS) }],
  group: 'host-a',
  ...extra,
});

/** Saves in a transaction, as the product does. */
async function save(histories: IAlertHistory[]) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      () => commitExecutionHistories(run, histories, [], session),
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}

type Profile = {
  op: string;
  planSummary: string;
  docsExamined: number;
  keysExamined: number;
  hasSortStage?: boolean;
};

/** What MongoDB did on alerthistories while `work` ran. */
async function profile(work: () => Promise<unknown>): Promise<Profile[]> {
  const { db } = mongoose.connection;
  await db.command({ profile: 0 });
  await db.dropCollection('system.profile').catch(() => undefined);
  await db.command({ profile: 2 });
  try {
    await work();
  } finally {
    await db.command({ profile: 0 });
  }
  return db
    .collection<Profile>('system.profile')
    .find({
      ns: `${db.databaseName}.alerthistories`,
      planSummary: { $exists: true },
    })
    .toArray();
}

beforeAll(async () => {
  await connectDB();
  await Promise.all([
    Alert.init(),
    AlertHistory.init(),
    DetectionExecution.init(),
  ]);
});

beforeEach(async () => {
  const alert = await Alert.create({
    team,
    name: 'History lookups',
    version: 1,
    enabled: true,
    interval: '1m',
    threshold: 1,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
  });
  alertId = alert._id;
  const windowStart = minute(OTHER_RECORDS);
  const created = await DetectionExecution.create({
    _id: `${team}:${alert.id}:${windowStart.toISOString()}`,
    team,
    alert: alertId,
    ruleVersion: 1,
    windowStart,
    dateRange: [minute(OTHER_RECORDS - 1), windowStart],
    token: 'history-lookup-token',
    status: 'completed',
    snapshot: {
      rule: detectionSnapshotFromDocument(alert),
      query: { where: 'true', whereLanguage: 'sql', filters: [] },
    },
  });
  run = created.toObject();
  await AlertHistory.collection.insertMany(
    Array.from({ length: OTHER_RECORDS }, (_, i) => ({
      team,
      alert: alertId,
      executionId: `earlier-${i}`,
      ruleVersion: 1,
      group: 'host-a',
      createdAt: minute(i),
      state: AlertState.OK,
      counts: 0,
      lastValues: [],
      fired: false,
    })),
  );
});

afterEach(clearDBCollections);
afterAll(closeDB);

describe('saving a result', () => {
  it('uses the index for a new result and for a retry', async () => {
    for (const examined of [0, 1]) {
      const operations = await profile(() => save([historyOf()]));
      expect(operations).toHaveLength(1);
      expect(operations[0].planSummary).toBe(
        'IXSCAN { executionId: 1, group: 1 }',
      );
      expect(operations[0].docsExamined).toBe(examined);
      expect(operations[0].keysExamined).toBeLessThanOrEqual(2);
    }
  });

  it('stores every field once, and a retry updates the same record', async () => {
    await save([historyOf()]);
    const [first, ...others] = await AlertHistory.find({
      executionId: run._id,
    }).lean();
    expect(others).toEqual([]);
    // No `__v`: bulkWrite does not add it, as findOneAndUpdate did. Nothing reads
    // the version of a finding, neither here nor in the release before.
    const expected = {
      _id: first._id,
      team,
      alert: alertId,
      executionId: run._id,
      ruleVersion: 1,
      group: 'host-a',
      createdAt: minute(OTHER_RECORDS),
      state: AlertState.ALERT,
      counts: 3,
      lastValues: [
        {
          _id: first.lastValues[0]['_id' as never],
          count: 3,
          startTime: minute(OTHER_RECORDS),
        },
      ],
      fired: false,
    };
    // toStrictEqual also fails on a field that should not be there, such as
    // an operator from the lookup.
    expect(first).toStrictEqual(expected);

    await save([historyOf({ counts: 4, state: AlertState.OK })]);
    const after = await AlertHistory.find({ executionId: run._id }).lean();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      _id: first._id,
      counts: 4,
      state: AlertState.OK,
    });
    expect(await AlertHistory.countDocuments()).toBe(OTHER_RECORDS + 1);
  });

  it('keeps one record for each group, with no group stored as empty', async () => {
    const histories = [historyOf(), historyOf({ group: undefined })];
    await save(histories);
    await save(histories);
    const saved = await AlertHistory.find({ executionId: run._id }).lean();
    expect(saved.map(h => h.group).sort()).toEqual(['', 'host-a']);
  });

  it('makes one record when two savers run at once', async () => {
    await Promise.all([
      save([historyOf({ counts: 5 })]),
      save([historyOf({ counts: 6 })]),
    ]);
    const saved = await AlertHistory.find({ executionId: run._id }).lean();
    expect(saved).toHaveLength(1);
    expect([5, 6]).toContain(saved[0].counts);
  });
});

describe('listing the latest findings', () => {
  const inOrder = async () =>
    (
      await AlertHistory.find({
        alert: alertId,
        team,
        executionId: { $type: 'string' },
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(100)
        .lean()
    ).map(h => h._id.toString());
  const listed = async () =>
    (await latestFindings(alertId.toString(), team)).map(h => h._id.toString());

  it('reads only the newest records', async () => {
    const operations = await profile(() =>
      latestFindings(alertId.toString(), team),
    );
    expect(operations).toHaveLength(2);
    for (const operation of operations) {
      expect(operation.planSummary).toBe('IXSCAN { alert: 1, createdAt: -1 }');
      expect(operation.docsExamined).toBeLessThanOrEqual(101);
    }
    expect(await listed()).toEqual(await inOrder());
  });

  it('keeps the same order when many records share a time at the cut-off', async () => {
    await AlertHistory.collection.insertMany(
      Array.from({ length: 250 }, (_, i) => ({
        team,
        alert: alertId,
        executionId: `tie-${i}`,
        group: `host-${i}`,
        createdAt: minute(OTHER_RECORDS + (i < 60 ? 1 : 0)),
        state: AlertState.ALERT,
        counts: 1,
        lastValues: [],
      })),
    );
    const ids = await listed();
    expect(ids).toHaveLength(100);
    expect(ids).toEqual(await inOrder());
  });

  it('reads a history with few findings only once, in the same order', async () => {
    const newest = await AlertHistory.find({ alert: alertId })
      .sort({ createdAt: -1 })
      .limit(90)
      .select('_id');
    await AlertHistory.updateMany(
      { alert: alertId, _id: { $nin: newest.map(h => h._id) } },
      { $unset: { executionId: '' } },
    );
    await AlertHistory.updateMany(
      { _id: { $in: newest.slice(0, 5).map(h => h._id) } },
      { $set: { createdAt: minute(OTHER_RECORDS + 1) } },
      { timestamps: false },
    );
    const operations = await profile(() =>
      latestFindings(alertId.toString(), team),
    );
    expect(operations).toHaveLength(1);
    const ids = await listed();
    expect(ids).toHaveLength(90);
    expect(ids).toEqual(await inOrder());
  });

  it('leaves out records without an execution, and lists a short history whole', async () => {
    await AlertHistory.deleteMany({});
    expect(await listed()).toEqual([]);
    await AlertHistory.collection.insertMany([
      { team, alert: alertId, executionId: 'one', createdAt: minute(1) },
      { team, alert: alertId, createdAt: minute(2) },
      {
        team: new mongoose.Types.ObjectId(),
        alert: alertId,
        executionId: 'other-team',
        createdAt: minute(3),
      },
    ]);
    const found = await latestFindings(alertId.toString(), team);
    expect(found.map(h => h.executionId)).toEqual(['one']);
  });
});
