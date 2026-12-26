import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import express from 'express';
import session from 'express-session';
import mongoose from 'mongoose';

import { isUserAuthenticated } from '@/middleware/auth';
import Connection from '@/models/connection';
import { Source, SourceDocument } from '@/models/source';
import Team from '@/models/team';
import User, { UserDocument } from '@/models/user';
import proxy from '@/routers/api/clickhouseProxy';
import dashboards from '@/routers/api/dashboards';
import savedSearch from '@/routers/api/savedSearch';
import passport from '@/utils/passport';

let fixtureStage = 'connect';
async function main() {
  assert.equal(process.env.CLICKSEC_QUERY_ISOLATED, '1');
  const mongo = process.env.CLICKSEC_QUERY_MONGO!;
  const upstream = process.env.CLICKSEC_QUERY_CH!;
  const output = process.env.CLICKSEC_QUERY_OUTPUT!;
  assert.equal(new URL(mongo).hostname, '127.0.0.1');
  assert.equal(new URL(upstream).hostname, '127.0.0.1');
  await mongoose.connect(mongo);
  const privateDirectory = await mkdtemp('/tmp/clicksec-query-fixture-');
  const password = randomBytes(24).toString('hex');
  const adminSql = async (query: string) => {
    const response = await fetch(upstream, { method: 'POST', body: query });
    assert.equal(
      response.status,
      200,
      `Synthetic ${query.split(' ').slice(0, 2).join(' ')} failed`,
    );
    return response.text();
  };
  let outage = false;
  let hold = false;
  const held: (() => void)[] = [];
  const relay = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const offset = /\bOFFSET\s+\{([A-Za-z0-9_]+):Int32\}/.exec(
        body.toString(),
      );
      const parameters = new URL(req.url!, 'http://localhost').searchParams;
      if (hold && offset && parameters.get(`param_${offset[1]}`) === '8')
        await new Promise<void>(resolve => held.push(resolve));
      if (outage) {
        res.destroy();
        return;
      }
      const headers: Record<string, string> = {};
      for (const name of [
        'content-type',
        'x-clickhouse-user',
        'x-clickhouse-key',
      ]) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      const result = await fetch(`${upstream}${req.url}`, {
        method: 'POST',
        body,
        headers,
      });
      res.writeHead(result.status, {
        'content-type': result.headers.get('content-type') ?? 'text/plain',
      });
      res.end(await result.text());
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  const relayPort = (relay.address() as { port: number }).port;
  const teams: {
    teamId: string;
    connectionId: string;
    database: string;
    host: string;
    username: string;
    password: string;
    user: UserDocument;
    source: SourceDocument;
  }[] = [];
  const origin = '2026-10-11 00:05:00';
  for (const suffix of ['a', 'b']) {
    const database = `query_${suffix}`;
    const username = `reader_${suffix}`;
    await adminSql(`CREATE DATABASE ${database}`);
    await adminSql(
      `CREATE TABLE ${database}.logs (Timestamp DateTime64(3), Body String, ServiceName String) ENGINE=MergeTree ORDER BY (Timestamp, Body)`,
    );
    await adminSql(
      `CREATE USER ${username} IDENTIFIED WITH plaintext_password BY '${password}'`,
    );
    await adminSql(`GRANT SELECT ON ${database}.* TO ${username}`);
    fixtureStage = 'team';
    const team = await Team.create({ name: `Synthetic query ${suffix}` });
    fixtureStage = 'user';
    const user = await User.create({
      team: team._id,
      email: `query-${suffix}@example.test`,
      role: 'owner',
    });
    fixtureStage = 'connection';
    const connection = await Connection.create({
      team: team._id,
      name: 'Synthetic managed read',
      host: `http://127.0.0.1:${relayPort}`,
      username,
      password: '',
    });
    fixtureStage = 'source';
    const source = await Source.create({
      team: team._id,
      name: 'Synthetic logs',
      kind: 'log',
      connection: connection._id,
      from: { databaseName: database, tableName: 'logs' },
      timestampValueExpression: 'Timestamp',
      bodyExpression: 'Body',
    });
    teams.push({
      teamId: String(team._id),
      connectionId: String(connection._id),
      database,
      host: `http://127.0.0.1:${relayPort}`,
      username,
      password,
      user,
      source,
    });
  }
  const bindings = join(privateDirectory, 'bindings.json');
  await writeFile(
    bindings,
    JSON.stringify({
      version: 1,
      teams: teams.map(
        ({ user: _user, source: _source, ...binding }) => binding,
      ),
    }),
    { mode: 0o600 },
  );
  process.env.CLICKSEC_MANAGED_READ_ENABLED = 'true';
  process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE = bindings;
  const insert = (body: string, seconds: number, service = 'checkout') =>
    adminSql(
      `INSERT INTO query_a.logs SELECT toDateTime64('${origin}',3)-INTERVAL ${seconds} SECOND, '${body}', '${service}'`,
    );
  for (let i = 0; i < 14; i++) await insert(`original-${i}`, 10 + i);
  await insert('historical', 90);
  for (let i = 1; i < 8; i++) await insert(`historical-${i}`, 90 + i);
  await adminSql(
    "INSERT INTO query_b.logs VALUES ('2026-10-11 00:04:50','foreign','checkout')",
  );
  const proxyFailures: {
    status: number;
    body: string;
    requestId: string | null;
    completedAt: string;
  }[] = [];
  const app = express();
  app.use(express.json());
  app.use(express.text());
  app.use(express.urlencoded({ extended: false }));
  app.use(
    session({
      secret: randomBytes(32).toString('hex'),
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.use(passport.initialize());
  app.use(passport.session());
  app.use((req, res, next) => {
    const requestUrl = req.url;
    const originalEnd = res.end;
    res.end = ((chunk: unknown, ...args: unknown[]) => {
      if (
        requestUrl.startsWith('/api/clickhouse-proxy') &&
        res.statusCode === 502 &&
        typeof chunk === 'string'
      ) {
        proxyFailures.push({
          status: res.statusCode,
          body: chunk,
          requestId: new URL(requestUrl, 'http://localhost').searchParams.get(
            'query_id',
          ),
          completedAt: new Date().toISOString(),
        });
      }
      return Reflect.apply(originalEnd, res, [chunk, ...args]);
    }) as typeof res.end;
    next();
  });

  // Only this disposable loopback fixture has a session bootstrap. Core routes
  // below still use the real session authentication and permission middleware.
  app.post('/fixture/session', (req, res, next) =>
    req.login(teams[req.body.tenant === 'b' ? 1 : 0].user, error =>
      error ? next(error) : res.json({ signedIn: true }),
    ),
  );
  app.get('/fixture/observations', (_req, res) => res.json(proxyFailures));
  app.post('/fixture/control', async (req, res) => {
    if (req.body.action === 'outage') outage = req.body.value;
    if (req.body.action === 'hold') hold = req.body.value;
    if (req.body.action === 'release')
      held.splice(0).forEach(resolve => resolve());
    if (req.body.action === 'ingest') {
      await insert('fresh-outside-range', -1);
      await insert('fresh-match', 1);
      await insert('fresh-filtered', 0, 'billing');
      await insert('duplicate', 2);
      await insert('duplicate', 2);
    }
    let retention;
    if (req.body.action === 'retention') {
      await adminSql(
        'CREATE TABLE query_a.expiry (received DateTime, Body String) ENGINE=MergeTree ORDER BY received TTL received + INTERVAL 1 SECOND',
      );
      await adminSql(
        "INSERT INTO query_a.expiry VALUES (now()-10,'expired'),(now()+3600,'retained')",
      );
      await adminSql(
        'ALTER TABLE query_a.expiry MATERIALIZE TTL SETTINGS mutations_sync=2',
      );
      retention = await adminSql(
        'SELECT Body FROM query_a.expiry ORDER BY Body',
      );
      assert.equal(retention, 'retained\n');
    }
    res.json({ outage, hold, held: held.length, retention });
  });
  // Match Next's /api forwarding prefix before API permission classification.
  app.use((req, _res, next) => {
    req.url = req.url.replace(/^\/api(?=\/)/, '');
    req.originalUrl = req.originalUrl.replace(/^\/api(?=\/)/, '');
    next();
  });
  app.use('/clickhouse-proxy', isUserAuthenticated, proxy);
  app.use('/saved-search', isUserAuthenticated, savedSearch);
  app.use('/dashboards', isUserAuthenticated, dashboards);
  app.get('/fixture.js', (_req, res) =>
    res.sendFile(join(output, 'browser.js')),
  );
  const config = {
    connection: teams[0].connectionId,
    source: String(teams[0].source._id),
    from: { databaseName: 'query_a', tableName: 'logs' },
    timestampValueExpression: 'Timestamp',
    select: 'Timestamp, Body, ServiceName',
    where: "ServiceName = 'checkout'",
    whereLanguage: 'sql',
    orderBy: 'Timestamp DESC, Body DESC',
    limit: { limit: 1, offset: 0 },
    dateRange: ['2026-10-11T00:02:00Z', '2026-10-11T00:05:00Z'],
  };
  app.get('/', (_req, res) =>
    res
      .type('html')
      .send(
        `<div id="root"></div><script>window.fixture=${JSON.stringify(config)}</script><script src="/fixture.js"></script>`,
      ),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  await writeFile(
    join(output, 'runtime.json'),
    JSON.stringify({
      baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      config,
      foreignConnection: teams[1].connectionId,
    }),
    { mode: 0o600 },
  );
  const close = async () => {
    held.splice(0).forEach(resolve => resolve());
    server.closeAllConnections();
    relay.closeAllConnections();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => relay.close(() => resolve())),
    ]);
    await mongoose.disconnect();
    await rm(privateDirectory, { recursive: true });
  };
  process.once('SIGTERM', () => {
    void close().then(() => process.exit(0));
  });
}
void main().catch(error => {
  console.error(
    JSON.stringify({
      fixtureFailed: true,
      stage: fixtureStage,
      errorName: error.name,
      validationFields:
        error instanceof mongoose.Error.ValidationError
          ? Object.keys(error.errors)
          : [],
    }),
  );
  process.exitCode = 1;
});
