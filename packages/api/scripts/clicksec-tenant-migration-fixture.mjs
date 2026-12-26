import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { MongoClient, ObjectId } from 'mongodb';

// Synthetic classifier fixture. Its receipt map is seeded here, not evidence
// that any historical production row has an authentic owner.
export async function runMigrationDryRun({
  mustSql,
  api,
  cookie,
  databases,
  restrictedConnection,
  sharedConnection,
  registrationEmail,
  mongoUri,
}) {
  const parsedMongo = new URL(mongoUri);
  assert.ok(
    ['localhost', '127.0.0.1'].includes(parsedMongo.hostname) &&
      parsedMongo.pathname === '/hyperdx-test',
    'Migration fixture requires loopback Mongo and /hyperdx-test',
  );
  const mongo = new MongoClient(mongoUri);
  const legacyDatabase = `${databases[0]}_legacy`;
  try {
    await mongo.connect();
    const metadata = mongo.db(parsedMongo.pathname.slice(1));
    const user = await metadata
      .collection('users')
      .findOne({ email: registrationEmail });
    assert.ok(user?.team instanceof ObjectId);
    const teamA = user.team;
    const teamB = new ObjectId();
    await metadata.collection('teams').insertOne({
      _id: teamB,
      name: 'Synthetic historical team B',
    });

    await mustSql(`CREATE DATABASE ${legacyDatabase}`);
    await mustSql(
      `CREATE TABLE ${legacyDatabase}.otel_logs (` +
        'RowId String, TeamClaim String, Payload String) ' +
        'ENGINE = MergeTree ORDER BY RowId',
    );
    await mustSql(
      `INSERT INTO ${legacyDatabase}.otel_logs VALUES ` +
        "('receipt-a', 'B', 'a-payload'), " +
        "('receipt-b', 'A', 'b-payload'), " +
        "('duplicate', 'A', 'first-payload'), " +
        "('duplicate', 'A', 'second-payload'), " +
        "('forged', 'A', 'forged-payload'), " +
        "('unmarked', '', 'old-payload')",
    );
    const legacyQuery =
      `SELECT RowId, TeamClaim, Payload FROM ${legacyDatabase}.otel_logs ` +
      'ORDER BY RowId, Payload FORMAT JSONEachRow';
    const legacyBefore = await mustSql(legacyQuery);
    const targetQueries = databases.map(
      database =>
        `SELECT Marker, TeamClaim FROM ${database}.otel_logs ` +
        'ORDER BY Marker FORMAT JSONEachRow',
    );
    const targetBefore = await Promise.all(targetQueries.map(mustSql));

    // Deliberately independent of the row's stored TeamClaim. These receipts
    // are test inputs only; real receipt authority remains a blocking gate.
    const rowHash = (rowId, payload) =>
      createHash('sha256').update(`${rowId}\0${payload}`).digest('hex');
    const fixtureReceipts = new Map([
      [
        'receipt-a',
        { teamId: teamA.toString(), hash: rowHash('receipt-a', 'a-payload') },
      ],
      [
        'receipt-b',
        { teamId: teamB.toString(), hash: rowHash('receipt-b', 'b-payload') },
      ],
      [
        'duplicate',
        {
          teamId: teamA.toString(),
          hash: rowHash('duplicate', 'first-payload'),
        },
      ],
      [
        'forged',
        { teamId: teamA.toString(), hash: rowHash('forged', 'other-payload') },
      ],
    ]);
    const rows = legacyBefore
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const groups = new Map([
      [teamA.toString(), []],
      [teamB.toString(), []],
      ['quarantine', []],
    ]);
    const idCounts = new Map();
    for (const row of rows) {
      idCounts.set(row.RowId, (idCounts.get(row.RowId) ?? 0) + 1);
    }
    for (const row of rows) {
      const receipt = fixtureReceipts.get(row.RowId);
      const destination =
        receipt &&
        idCounts.get(row.RowId) === 1 &&
        receipt.hash === rowHash(row.RowId, row.Payload)
          ? receipt.teamId
          : 'quarantine';
      groups.get(destination).push(row);
    }
    assert.equal(groups.get(teamA.toString()).length, 1);
    assert.equal(groups.get(teamB.toString()).length, 1);
    assert.deepEqual(
      [
        groups.get(teamA.toString()).map(row => row.RowId),
        groups.get(teamB.toString()).map(row => row.RowId),
        groups
          .get('quarantine')
          .map(row => row.RowId)
          .sort(),
      ],
      [
        ['receipt-a'],
        ['receipt-b'],
        ['duplicate', 'duplicate', 'forged', 'unmarked'],
      ],
    );
    assert.equal(rows.length, 6);
    const cohortHashes = [...groups.values()].map(group =>
      createHash('sha256').update(JSON.stringify(group)).digest('hex'),
    );

    const createSource = async (name, connection) => {
      const response = await api('/sources', {
        method: 'POST',
        cookie,
        json: {
          kind: 'log',
          name,
          connection,
          from: {
            databaseName: databases[0],
            tableName: 'otel_logs',
            clicksecExactRead: 'event-id-v1',
          },
          timestampValueExpression: 'Timestamp',
          defaultTableSelectExpression: 'Payload',
        },
      });
      assert.equal(response.status, 200, response.body);
      return new ObjectId(JSON.parse(response.body).id);
    };
    const restrictedSource = await createSource(
      'Old restricted source',
      restrictedConnection,
    );
    const sharedSource = await createSource(
      'Old shared source',
      sharedConnection,
    );
    const sources = metadata.collection('sources');
    const sourceIds = [restrictedSource, sharedSource];
    // Simulate old records only inside this disposable Mongo fixture.
    await sources.updateMany(
      { _id: { $in: sourceIds } },
      { $unset: { 'from.clicksecTeamId': '' } },
    );
    const restrictedDoc = await sources.findOne({ _id: restrictedSource });
    assert.ok(restrictedDoc);
    const wrongTeamSource = new ObjectId();
    await sources.insertOne({
      ...restrictedDoc,
      _id: wrongTeamSource,
      team: teamB,
      name: 'Old wrong-team connection source',
      from: { ...restrictedDoc.from },
    });
    sourceIds.push(wrongTeamSource);
    const before = await sources
      .find({ _id: { $in: sourceIds } })
      .sort({ name: 1 })
      .toArray();
    assert.equal(before.length, 3);

    // No server-owned managed mapping exists. Even the restricted credential
    // and its team-owned Connection cannot authorize Source repair.
    const decisions = [];
    for (const source of before) {
      const connection = await metadata
        .collection('connections')
        .findOne({ _id: source.connection });
      assert.ok(connection);
      const disposition = !connection.team.equals(source.team)
        ? 'wrong-team-connection'
        : connection.username === 'api'
          ? 'shared-credential'
          : 'no-managed-binding';
      assert.equal(source.from.clicksecTeamId, undefined);
      decisions.push({
        source: source._id.toString(),
        disposition,
      });
    }
    assert.deepEqual(decisions.map(row => row.disposition).sort(), [
      'no-managed-binding',
      'shared-credential',
      'wrong-team-connection',
    ]);
    const after = await sources
      .find({ _id: { $in: sourceIds } })
      .sort({ name: 1 })
      .toArray();
    assert.deepEqual(after, before, 'Dry-run mutated old Source documents');
    assert.equal(await mustSql(legacyQuery), legacyBefore);
    assert.deepEqual(
      await Promise.all(targetQueries.map(mustSql)),
      targetBefore,
    );
    console.log(
      `synthetic migration dry-run: receipt-matched A=1 B=1, quarantine=4, ` +
        `cohort hashes=${cohortHashes.join(',')}; old Sources hold=3 ` +
        '(restricted=no-managed-binding, shared=shared-credential, ' +
        'wrong-team=wrong-team-connection); legacy/target rows and Source ' +
        'docs unchanged after fixture seeding',
    );
  } finally {
    try {
      await mustSql(`DROP DATABASE IF EXISTS ${legacyDatabase} SYNC`);
    } finally {
      await mongo.close();
    }
  }
}
