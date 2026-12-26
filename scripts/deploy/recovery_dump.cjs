// Everything the running backup knows about MongoDB: dump, load and compare.
// Runs in a small container from the app image, in the network of the database.
// When PostgreSQL replaces MongoDB (#29), pg_dump and pg_restore take this place.
'use strict';
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const readline = require('node:readline');
const { clearInterval, setInterval } = require('node:timers');
const { createGunzip, createGzip } = require('node:zlib');
const { MongoClient, BSON } = require('/app/node_modules/mongodb');
const {
  Input,
  keepKey,
  openPiece,
  pieceName,
  say,
  sendPiece,
  settingsFrom,
} = require('./recovery_pieces.cjs');

const MB = 1024 * 1024;
const LARGEST = 8 * MB;
const WINDOW = 'minSnapshotHistoryWindowInSeconds';
const ROOM_SECONDS = 600;

const uri = process.env.CLICKSEC_DATABASE_URI;
if (!uri)
  throw new Error(
    'the app has no MONGO_URI setting, so its database cannot be read',
  );

const documents = (db, name, session) =>
  db
    .collection(name)
    .find({}, { session, raw: true, sort: { _id: 1 }, batchSize: 500 });

const sumUp = () => {
  const hash = createHash('sha256');
  let rows = 0;
  return {
    add(raw) {
      rows++;
      hash.update(raw);
    },
    result: () => ({ rows, hash: hash.digest('hex') }),
  };
};

/** Cut where the records themselves say so. A change then alters one piece, not all after it. */
const isCut = (raw, size) =>
  size >= LARGEST ||
  (size >= MB / 4 &&
    createHash('md5').update(raw.subarray(4, 24)).digest()[0] < 8);

const collections = async db =>
  (await db.listCollections({}, { nameOnly: false }).toArray())
    .filter(
      item => item.type === 'collection' && !item.name.startsWith('system.'),
    )
    .sort((a, b) => (a.name < b.name ? -1 : 1));

const refuseAccounts = async client => {
  if (await client.db('admin').collection('system.users').countDocuments({}))
    throw new Error(
      'the database has accounts of its own, which this backup does not copy',
    );
};

const usedKeys = async db =>
  (await db.collection('pipelinesecrets').distinct('keyId'))
    .filter(id => typeof id === 'string')
    .sort();

/** Would a dump work? Reads one record of one moment and changes nothing. */
const check = async client => {
  const db = client.db();
  await refuseAccounts(client);
  const session = client.startSession({ snapshot: true });
  for (const { name } of (await collections(db)).slice(0, 1))
    await db.collection(name).findOne({}, { session });
  await session.endSession();
  await say({ check: 'ok', secretKeyIds: await usedKeys(db) });
};

const dump = async (client, request, onStop) => {
  const settings = settingsFrom(request.settings);
  const db = client.db();
  const admin = client.db('admin');
  await refuseAccounts(client);
  // The database forgets old moments after five minutes. A large dump takes longer.
  const old = (await admin.command({ getParameter: 1, [WINDOW]: 1 }))[WINDOW];
  const setWindow = seconds =>
    admin.command({ setParameter: 1, [WINDOW]: Math.ceil(seconds) });
  let widening = Promise.resolve();
  const reset = async () => {
    clearInterval(timer);
    await widening.catch(() => {});
    await setWindow(Math.min(old, 300));
  };
  onStop(reset);
  // Keeping old versions costs space, so ask only for what this dump has needed so far
  // and ten minutes more. If this fails, the dump ends with an error, never with two moments.
  const begin = Date.now();
  await setWindow(ROOM_SECONDS);
  const timer = setInterval(() => {
    widening = setWindow((Date.now() - begin) / 1000 + ROOM_SECONDS);
    widening.catch(() => {});
  }, 60000);
  const result = { pieces: [], collections: {}, bytes: 0, contents: {} };
  try {
    const session = client.startSession({ snapshot: true });
    const found = await collections(db);
    for (const item of found) {
      result.collections[item.name] = BSON.EJSON.stringify({
        options: item.options,
        indexes: await db.collection(item.name).indexes(),
      });
    }
    for (const { name } of found) {
      const sum = sumUp();
      let part = [],
        size = 0;
      const cut = async () => {
        if (!size) return;
        const data = Buffer.concat(part, size);
        const piece = pieceName(
          settings,
          'records',
          name,
          createHash('sha256').update(data).digest('hex'),
        );
        part = [];
        size = 0;
        result.pieces.push([name, piece]);
        await sendPiece(settings, piece, {}, async target => {
          const zip = createGzip({ level: 1 });
          zip.pipe(target);
          zip.end(data);
          await once(zip, 'end');
        });
      };
      for await (const doc of documents(db, name, session)) {
        const raw = Buffer.from(doc);
        sum.add(raw);
        part.push(raw);
        size += raw.length;
        result.bytes += raw.length;
        if (isCut(raw, size)) await cut();
      }
      await cut();
      result.contents[name] = sum.result();
    }
    // Every read above used this one moment.
    result.moment = new Date(
      session.snapshotTime.getHighBits() * 1000,
    ).toISOString();
    await session.endSession();
  } finally {
    await reset();
  }
  await say({ database: { ...result, secretKeyIds: await usedKeys(db) } });
};

const contents = async client => {
  const db = client.db();
  const result = {};
  for (const { name } of await collections(db)) {
    const sum = sumUp();
    for await (const doc of documents(db, name)) sum.add(Buffer.from(doc));
    result[name] = sum.result();
  }
  await say({ contents: result });
};

/** Make an empty server usable. It gets the address that the app will use. */
const begin = async (client, request) => {
  const admin = client.db('admin');
  try {
    await admin.command({
      replSetInitiate: {
        _id: request.set,
        members: [{ _id: 0, host: request.host }],
      },
    });
  } catch (error) {
    if (error.codeName !== 'AlreadyInitialized') throw error;
  }
  for (let tries = 0; tries < 120; tries++) {
    if ((await admin.command({ hello: 1 })).isWritablePrimary) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('the new database did not get ready');
};

/** Encrypted pieces come on the input, each after a line with its collection and size. */
const load = async (client, request) => {
  await begin(client, request);
  const db = client.db();
  if ((await collections(db)).length)
    throw new Error('the new database is not empty');
  for (const [name, text] of Object.entries(request.collections))
    await db.createCollection(name, BSON.EJSON.parse(text).options);
  const input = new Input(process.stdin);
  keepKey(await input.line());
  for (let piece; (piece = await input.line()) && !piece.end; ) {
    const parts = [];
    const unzip = createGunzip();
    const read = (async () => {
      for await (const data of unzip) parts.push(data);
    })();
    await Promise.all([openPiece(input, piece.size, unzip), read]);
    const data = Buffer.concat(parts);
    const batch = [];
    for (let at = 0; at < data.length; ) {
      const length = data.readInt32LE(at);
      if (length < 5 || at + length > data.length)
        throw new Error('the records are damaged');
      // Keep the exact type of each value, so that the hash stays the same.
      batch.push(
        BSON.deserialize(data.subarray(at, at + length), {
          promoteValues: false,
          promoteBuffers: false,
          bsonRegExp: true,
        }),
      );
      at += length;
    }
    for (let at = 0; at < batch.length; at += 1000)
      await db.collection(piece.name).insertMany(batch.slice(at, at + 1000), {
        ordered: false,
        bypassDocumentValidation: true,
        ignoreUndefined: false,
      });
    await say({ unpacked: true });
  }
  for (const [name, text] of Object.entries(request.collections)) {
    const indexes = BSON.EJSON.parse(text).indexes.filter(
      index => index.name !== '_id_',
    );
    if (indexes.length)
      await db.command({
        createIndexes: name,
        indexes: indexes,
      });
  }
  await say({ loaded: true });
};

const main = async () => {
  const request = JSON.parse(process.env.CLICKSEC_REQUEST ?? '');
  if (request.do === 'dump') {
    // The names of known pieces do not fit in a setting, so they come on the input.
    const lines = readline.createInterface({ input: process.stdin });
    request.settings = JSON.parse((await once(lines, 'line'))[0]);
  }
  // A new database has no replica set yet, so talk to this one server only.
  const address =
    request.do === 'load' ? uri.replace(/([?&])replicaSet=[^&]*&?/, '$1') : uri;
  const client = await new MongoClient(address, {
    directConnection: true,
    serverSelectionTimeoutMS: 30000,
  }).connect();
  try {
    if (request.do === 'dump') {
      let reset = async () => {};
      // When the backup is killed, its end of this pipe closes.
      process.stdin.on('close', () => reset().finally(() => process.exit(1)));
      process.stdin.resume();
      await dump(client, request, action => {
        reset = action;
      });
      reset = async () => {};
    } else if (request.do === 'load') await load(client, request);
    else if (request.do === 'check') await check(client);
    else await contents(client);
  } finally {
    await client.close();
  }
};

main().then(
  () => process.exit(0),
  error => {
    // A message of the driver can hold an address or a record.
    const own =
      error.constructor === Error
        ? error.message
        : (error.codeName ?? error.name);
    process.stderr.write(own + '\n');
    process.exit(1);
  },
);
