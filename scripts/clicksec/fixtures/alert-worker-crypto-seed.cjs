// Runs inside the app image for alert-worker-crypto-proof.mjs. It creates the
// keystore, connections and alerts with the app's own compiled code, then
// exits, so that the worker has to start cold. Input arrives on stdin.
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const build = process.argv[2];
const fromApp = createRequire(path.join(build, 'index.js'));
const app = file => fromApp(path.join(build, file));

const { connectDB, mongooseConnection } = app('models/index.js');
const { createTeam } = app('controllers/team.js');
const { createConnection } = app('controllers/connection.js');
const { createAlert } = app('controllers/alerts.js');
const Connection = app('models/connection.js').default;
const { PipelineSecretModel } = app('models/pipelineSecret.js');
const { SavedSearch } = app('models/savedSearch.js');
const { Source } = app('models/source.js');
const crypto = app('pipelines/secrets.js');
const mongoose = fromApp('mongoose');

async function main() {
  const { host, connections } = JSON.parse(readFileSync(0, 'utf8'));
  await connectDB();
  // This is what the API server does at startup; it generates the keys.
  await crypto.initializePipelineCryptoRuntime();
  const team = await createTeam({ name: 'Synthetic team' });
  const teamId = team._id.toString();
  const ids = {};

  const connect = async (kind, { username, password }) => {
    const fields = { name: kind, host, username };
    if (kind === 'legacy')
      // Written before encryption existed: plaintext and no revision.
      return Connection.create({ ...fields, team: team._id, password });
    return createConnection(teamId, { ...fields, password });
  };

  // Retire and revoke the first key for real, then put back the row that was
  // encrypted with it, as restoring an old backup would.
  if (connections.revoked) {
    const connection = await connect('revoked', connections.revoked);
    const secret = { owner: { $exists: true } };
    const old = await PipelineSecretModel.collection.findOne(secret);
    await crypto.rotatePipelineRecipientKey();
    await crypto.revokePipelineRecipientKey(old.keyId);
    await PipelineSecretModel.collection.replaceOne({ _id: old._id }, old);
    ids.revoked = { connection: connection.id };
  }

  for (const [kind, credentials] of Object.entries(connections)) {
    if (!ids[kind])
      ids[kind] = { connection: (await connect(kind, credentials)).id };
    const _id = new mongoose.Types.ObjectId(ids[kind].connection);

    if (['missing', 'revoked', 'invalid'].includes(kind)) {
      // The right password, in plaintext, is there for the taking. Using it
      // would work, so ClickHouse's query log would show the fallback.
      await Connection.collection.updateOne(
        { _id },
        { $set: { password: credentials.password } },
      );
      const { passwordSecret } = await Connection.collection.findOne({ _id });
      const row = { _id: passwordSecret };
      if (kind === 'missing')
        await PipelineSecretModel.collection.deleteOne(row);
      if (kind === 'invalid') {
        const stored = await PipelineSecretModel.collection.findOne(row);
        const damaged = Buffer.from(stored.ciphertext.buffer);
        damaged[damaged.length - 1] ^= 1;
        await PipelineSecretModel.collection.updateOne(row, {
          $set: { ciphertext: damaged },
        });
      }
    }

    const source = await Source.create({
      kind: 'log',
      team: team._id,
      name: kind,
      connection: _id,
      from: { databaseName: 'proof', tableName: 'logs' },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression: 'Timestamp, Body',
    });
    const search = await SavedSearch.create({
      team: team._id,
      name: kind,
      select: 'Body',
      where: "Body = 'synthetic event'",
      whereLanguage: 'sql',
      orderBy: 'Timestamp',
      source: source._id,
    });
    // The threshold is out of reach, so the alert is evaluated and saved with
    // its count but has nothing to notify.
    const alert = await createAlert(
      team._id,
      {
        source: 'saved_search',
        savedSearchId: search.id,
        channel: { type: null },
        interval: '1m',
        thresholdType: 'above',
        threshold: 1000000,
        name: kind,
      },
      new mongoose.Types.ObjectId(),
    );
    ids[kind].alert = alert.id;
  }
  await mongooseConnection.close();
  console.log(`\nSEED ${JSON.stringify({ team: teamId, ids })}`);
}

main().then(
  () => process.exit(0),
  error => {
    console.error(error);
    process.exit(1);
  },
);
