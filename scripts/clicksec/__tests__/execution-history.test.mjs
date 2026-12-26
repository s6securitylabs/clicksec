// Runs the execution history scripts in a real mongosh, the way an operator
// does. Point it at a running test container; it uses its own database there:
//
//   CLICKSEC_TEST_MONGO_CONTAINER=name CLICKSEC_TEST_MONGO_PORT=29999 \
//     node --test scripts/clicksec/__tests__/execution-history.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, beforeEach, test } from 'node:test';

const container = process.env.CLICKSEC_TEST_MONGO_CONTAINER;
const port = process.env.CLICKSEC_TEST_MONGO_PORT ?? '27017';
const database = `execution-history-test-${process.pid}`;
const options = {
  skip: container ? false : 'CLICKSEC_TEST_MONGO_CONTAINER is not set',
};

const mongosh = (source, env = {}) =>
  spawnSync(
    'docker',
    [
      'exec',
      '-i',
      ...Object.entries(env).flatMap(([key, value]) => [
        '-e',
        `${key}=${value}`,
      ]),
      container,
      ...['mongosh', '--quiet', '--port', port, database],
      ...['--file', '/dev/stdin'],
    ],
    { input: source, encoding: 'utf8' },
  );
const json = result => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
};
const run = (name, env) =>
  mongosh(
    readFileSync(
      new URL(`../execution-history/${name}.mongosh.js`, import.meta.url),
    ),
    env,
  );
const ids = () =>
  json(
    mongosh(
      `print(JSON.stringify(db.detectionexecutions.distinct('_id').sort()))`,
    ),
  );

const FIXTURE = `
  db.dropDatabase();
  const day = 86400000, now = Date.now();
  const old = new Date(now - 60 * day);
  const team = ObjectId(), alert = ObjectId();
  const runs = db.detectionexecutions;
  runs.createIndex({ team: 1, alert: 1, windowStart: -1 });
  runs.createIndex({ team: 1, alert: 1, status: 1 });
  runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  runs.createIndex({ snapshotId: 1 },
    { partialFilterExpression: { snapshotId: { $exists: true } } });
  let minute = 0;
  const add = (_id, fields) => runs.insertOne({
    _id, team, alert, ruleVersion: 1, status: 'completed', notifications: [],
    windowStart: new Date(old.getTime() + minute++ * 60000), updatedAt: old,
    snapshot: { rule: { name: 'secret rule' }, query: { where: 'secret' } },
    ...fields,
  });
  add('old-completed', {});
  add('old-failed', { status: 'failed' });
  add('old-reconciled', { status: 'reconciled', ruleVersion: 2 });
  add('keep-held', { status: 'needs_reconciliation', ruleVersion: 2 });
  add('keep-uncertain', { notifications: [{ status: 'uncertain' }], ruleVersion: 3 });
  add('keep-evaluating', { status: 'evaluating', ruleVersion: 3 });
  add('keep-persisting', { status: 'persisting', ruleVersion: 3 });
  add('keep-recent', { updatedAt: new Date(now - 30 * day), ruleVersion: 5 });
  add('keep-undated', { updatedAt: null, ruleVersion: 5 });
  add('keep-expiring', { expiresAt: new Date(now + day), ruleVersion: 5 });
  add('keep-marked', { caseIds: [ObjectId()], ruleVersion: 5 });
  add('keep-in-case', { ruleVersion: 5 });
  add('keep-listed', { ruleVersion: 5 });
  db.cases.insertOne({ team, findings: [
    { alertId: alert }, { executionId: 'keep-in-case' }, { executionId: 'gone' }] });
  db.alerthistories.insertOne({ executionId: 'keep-listed' });
`;
const OLD = ['old-completed', 'old-failed', 'old-reconciled'];

beforeEach(() => {
  if (container) assert.equal(mongosh(FIXTURE).status, 0);
});
after(() => {
  if (container) mongosh('db.dropDatabase()');
});

test('clean-up only reports unless it is told to delete', options, () => {
  const before = ids();
  const result = json(run('remove-old'));
  assert.match(result.mode, /nothing was deleted/);
  assert.equal(result.lookedAt, 13);
  assert.equal(result.canBeRemoved, 3);
  assert.equal(result.deleted, 0);
  assert.deepEqual(result.skipped, {
    hasExpiryDate: 1,
    held: 2,
    unfinished: 2,
    linkedToCase: 2,
    tooRecent: 2,
    findingStillListed: 1,
  });
  assert.deepEqual(ids(), before);
});

test('clean-up deletes exactly the old finished records', options, () => {
  const before = ids();
  const env = { DELETE_OLD_EXECUTIONS: 'yes', BATCH_SIZE: '2', PAUSE_MS: '0' };
  assert.equal(json(run('remove-old', env)).deleted, 3);
  assert.deepEqual(
    ids(),
    before.filter(id => !OLD.includes(id)),
  );
  assert.equal(json(run('remove-old', env)).deleted, 0);
});

test('clean-up stops at its limit and can be continued', options, () => {
  const env = { DELETE_OLD_EXECUTIONS: 'yes', MAX_DELETE: '1', PAUSE_MS: '0' };
  assert.equal(json(run('remove-old', env)).deleted, 1);
  assert.equal(ids().length, 12);
  assert.equal(json(run('remove-old', env)).deleted, 1);
});

test('clean-up refuses unclear or unsafe settings', options, () => {
  const before = ids();
  for (const env of [
    { DELETE_OLD_EXECUTIONS: 'true' },
    { DELETE_OLD_EXECUTIONS: 'yes', OLDER_THAN_DAYS: '30' },
    { DELETE_OLD_EXECUTIONS: 'yes', BATCH_SIZE: '100000' },
  ])
    assert.notEqual(run('remove-old', env).status, 0);
  assert.deepEqual(ids(), before);
});

test('report counts correctly and shows no record contents', options, () => {
  const result = run('report');
  const report = json(result);
  assert.equal(report.executions.records, 13);
  assert.equal(report.held, 1);
  assert.equal(report.unfinished, 2);
  assert.deepEqual(report.expiry, {
    indexPresent: true,
    withExpiryDate: 1,
    withoutExpiryDate: 12,
  });
  assert.deepEqual(report.linkedToCase, {
    inCases: 2,
    stillStored: 1,
    willExpire: 0,
  });
  assert.equal(report.distinctRuleVersions.versions, 4);
  assert.doesNotMatch(result.stdout, /secret/);
});

test('report finds every version, including short-lived ones', options, () => {
  assert.equal(
    mongosh(`
      const team = ObjectId();
      const rows = [];
      for (const versions of [[1], [1, 2], [1, 1, 2, 3, 3, 3, 4, 9], Array.from({ length: 400 }, (_, i) => 1 + Math.floor(i / 7))]) {
        const alert = ObjectId();
        versions.forEach((ruleVersion, i) => rows.push({ _id: alert + ':' + i, team, alert, ruleVersion, windowStart: new Date(i * 60000), status: 'completed' }));
      }
      db.detectionexecutions.insertMany(rows);`).status,
    0,
  );
  const { distinctRuleVersions } = json(run('report'));
  assert.equal(distinctRuleVersions.detections, 5);
  assert.equal(distinctRuleVersions.versions, 4 + 1 + 2 + 5 + 58);
});

test(
  'report works before the new release has added its indexes',
  options,
  () => {
    assert.equal(
      mongosh(
        `db.detectionexecutions.dropIndex('expiresAt_1');db.detectionexecutions.dropIndex('snapshotId_1')`,
      ).status,
      0,
    );
    const report = json(run('report'));
    assert.equal(report.expiry.indexPresent, false);
    assert.equal(report.usingSharedSnapshot, 0);
  },
);

test(
  'rollback puts back the exact snapshot, and only when asked',
  options,
  () => {
    assert.equal(
      mongosh(`
      db.detectionrulesnapshots.insertOne({ _id: 'shared', snapshot: { rule: {}, query: { where: '$notAField', 'a.b': { $c: 1 } } } });
      for (const [_id, status] of [['new-held', 'needs_reconciliation'], ['new-failed', 'failed'], ['new-done', 'completed']])
        db.detectionexecutions.insertOne({ _id, status, snapshotId: 'shared' });`)
        .status,
      0,
    );
    const restored = () =>
      json(
        mongosh(
          `print(JSON.stringify(db.detectionexecutions.find({ snapshotId: 'shared', snapshot: { $exists: true } }).sort({ _id: 1 }).toArray()))`,
        ),
      );
    assert.equal(json(run('prepare-rollback')).needSnapshot, 2);
    assert.equal(restored().length, 0);
    assert.equal(json(run('prepare-rollback', { WRITE: 'yes' })).restored, 2);
    assert.deepEqual(
      restored().map(({ _id, snapshot }) => [_id, snapshot]),
      ['new-failed', 'new-held'].map(id => [
        id,
        { rule: {}, query: { where: '$notAField', 'a.b': { $c: 1 } } },
      ]),
    );
    const all = json(
      run('prepare-rollback', { WRITE: 'yes', FINISHED_TOO: 'yes' }),
    );
    assert.equal(all.restored, 1);
  },
);

const STUCK = `
  const stuck = (_id, fields) => add(_id, { status: 'evaluating', token: 't-' + _id, version: 1, ...fields });
  runs.deleteMany({});
  stuck('stuck-1', {});
  stuck('stuck-2', {});
  stuck('stuck-3', { alert: ObjectId(), failureCount: 1, version: 3 });
  stuck('leave-running', {});
  stuck('leave-expired-lease', {});
  stuck('leave-recent', { updatedAt: new Date(now - 3600000) });
  stuck('leave-undated', { updatedAt: null });
  stuck('leave-marked', { caseIds: [ObjectId()] });
  stuck('leave-in-case', {});
  stuck('leave-uncertain', { notifications: [{ status: 'uncertain' }] });
  stuck('leave-sent', { notifications: [{ status: 'acknowledged' }] });
  stuck('leave-persisting', { status: 'persisting', histories: [{ state: 'OK' }] });
  stuck('leave-held', { status: 'needs_reconciliation' });
  stuck('leave-completed', { status: 'completed' });
  db.cases.insertOne({ team, findings: [{ executionId: 'leave-in-case' }] });
  db.detectionexecutionleases.insertMany([
    { _id: 'a', executionId: 'leave-running', until: new Date(now + day) },
    { _id: 'b', executionId: 'leave-expired-lease', until: new Date(0) }]);
`;
const stored = () =>
  json(
    mongosh(
      `print(JSON.stringify(db.detectionexecutions.find().sort({ _id: 1 }).toArray()))`,
    ),
  );
const fillStuck = () => assert.equal(mongosh(`${FIXTURE}\n${STUCK}`).status, 0);

test('closing stuck checks only reports by default', options, () => {
  fillStuck();
  const before = stored();
  const result = json(run('close-stuck'));
  assert.match(result.mode, /nothing was changed/);
  assert.equal(result.lookedAt, 13);
  assert.equal(result.canBeClosed, 3);
  assert.equal(result.closed, 0);
  assert.deepEqual(result.skipped, {
    held: 2,
    beingWorkedOn: 2,
    linkedToCase: 2,
    hasResultsOrReceipts: 2,
    tooRecent: 2,
  });
  assert.deepEqual(stored(), before);
});

test('closing stuck checks changes exactly those', options, () => {
  fillStuck();
  const before = stored();
  const env = { CLOSE_STUCK_EXECUTIONS: 'yes', BATCH_SIZE: '2', PAUSE_MS: '0' };
  const started = Date.now();
  assert.equal(json(run('close-stuck', env)).closed, 3);
  const after = stored();
  const isStuck = ({ _id }) => _id.startsWith('stuck-');
  assert.deepEqual(
    after.filter(row => !isStuck(row)),
    before.filter(row => !isStuck(row)),
  );
  for (const row of after.filter(isStuck)) {
    const old = before.find(({ _id }) => _id === row._id);
    assert.equal(row.status, 'failed');
    assert.equal(row.version, old.version + 1);
    assert.equal(row.failureCount, (old.failureCount ?? 0) + 1);
    assert.match(row.lastFailure.errors[0].message, /sent nothing/);
    const days = (new Date(row.expiresAt) - started) / 86400000;
    assert.ok(days > 30.9 && days < 31.1, `expires in ${days} days`);
    // What was checked is kept as it was.
    assert.deepEqual(row.snapshot, old.snapshot);
    assert.equal(row.windowStart, old.windowStart);
  }
  assert.equal(json(run('close-stuck', env)).closed, 0);
});

test('closing stuck checks stops at its limit', options, () => {
  fillStuck();
  const env = { CLOSE_STUCK_EXECUTIONS: 'yes', MAX_CLOSE: '1', PAUSE_MS: '0' };
  assert.equal(json(run('close-stuck', env)).closed, 1);
  assert.equal(json(run('close-stuck', env)).closed, 1);
  assert.equal(stored().filter(row => row.status === 'failed').length, 2);
});

test('closing leaves a check that a worker takes meanwhile', options, () => {
  fillStuck();
  // Take one over at the last moment, between the script's read and write.
  const source = readFileSync(
    new URL('../execution-history/close-stuck.mongosh.js', import.meta.url),
    'utf8',
  ).replace(
    'const now = new Date();',
    `executions.updateOne({ _id: 'stuck-1' }, { $set: { token: 'new owner' } });
    const now = new Date();`,
  );
  assert.match(source, /new owner/);
  const result = json(mongosh(source, { CLOSE_STUCK_EXECUTIONS: 'yes' }));
  assert.equal(result.canBeClosed, 3);
  assert.equal(result.closed, 2);
  const taken = stored().find(({ _id }) => _id === 'stuck-1');
  assert.equal(taken.status, 'evaluating');
});

test('closing refuses unclear or unsafe settings', options, () => {
  fillStuck();
  const before = stored();
  for (const env of [
    { CLOSE_STUCK_EXECUTIONS: 'true' },
    { CLOSE_STUCK_EXECUTIONS: 'yes', OLDER_THAN_HOURS: '0' },
    { CLOSE_STUCK_EXECUTIONS: 'yes', BATCH_SIZE: '5000' },
  ])
    assert.notEqual(run('close-stuck', env).status, 0);
  assert.deepEqual(stored(), before);
});
