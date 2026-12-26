import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

// Runs in a process of its own: Jest replaces module loading and fetch.
const script = `
  const http = require('node:http');
  const slots = [1, 2].map(n => Symbol.for('undici.globalDispatcher.' + n));
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', part => (body += part));
    request.on('end', () => response.end(body));
  });
  server.listen(0, '127.0.0.1', async () => {
    const url = 'http://127.0.0.1:' + server.address().port;
    if (process.env.FETCH_BEFORE) await (await fetch(url)).text();
    const before = slots.map(slot => globalThis[slot]);
    const { webhookConnection } = require('@/utils/webhookConnection');
    const kept = slots.every((slot, i) => globalThis[slot] === before[i]);
    const reply = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Length': '9' },
      body: 'synthetic',
    }).then(
      response => response.text(),
      error => String(error.cause ?? error),
    );
    const ready = typeof webhookConnection.dispatcher.dispatch;
    process.stdout.write(
      'RESULT ' + JSON.stringify({ used: before[0] != null, kept, reply, ready }),
      () => process.exit(0),
    );
  });
`;

it.each([
  ['is used for the first time afterwards', false],
  ['was used before', true],
])(
  "loading the webhook connection leaves Node's own fetch alone when it %s",
  async (_when, fetchBefore) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        '-r',
        'tsconfig-paths/register',
        '-e',
        script,
      ],
      {
        cwd: resolve(__dirname, '../../..'),
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          EXPRESS_SESSION_SECRET: 'synthetic',
          FRONTEND_URL: 'http://127.0.0.1',
          // Nothing here connects to a database.
          MONGO_URI: 'mongodb://127.0.0.1:9/none',
          CLICKHOUSE_HOST: 'http://127.0.0.1:9',
          ...(fetchBefore && { FETCH_BEFORE: '1' }),
        },
        timeout: 60_000,
      },
    );
    expect(JSON.parse(stdout.split('RESULT ')[1])).toEqual({
      used: fetchBefore,
      kept: true,
      // A request that states its own length is the one that failed.
      reply: 'synthetic',
      ready: 'function',
    });
  },
  70_000,
);
