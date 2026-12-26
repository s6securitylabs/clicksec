import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { WebhookService } from '@hyperdx/common-utils/dist/types';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { AlertState } from '@/models/alert';
import { newId, toTeamId, transaction } from '@/storage/core';
import {
  announce,
  listAlertDeliveries,
  openProblems,
} from '@/storage/notifications';
import { prepareNotificationStorage } from '@/storage/notifications/allTeams';
import { installTestSecretStore } from '@/testSupport/secretStore';
import { createTestWebhook } from '@/testSupport/webhooks';

// The other tests of the sender put the keys in place themselves. Here the task
// runs as in a plain installation: in a process of its own, and with keys and a
// channel that another process has stored.

const API = path.resolve(__dirname, '../../../..');
const team = toTeamId(newId());
const alertId = newId();

let root: string;
let server: Server;
let received: string[];
let sender: ChildProcess | undefined;
let output: string;

function startSender({ once }: { once: boolean }) {
  const env = { ...process.env };
  delete env.CLICKSEC_SUPPORTED_PROFILE;
  output = '';
  sender = spawn(
    process.execPath,
    [
      '-r',
      'ts-node/register/transpile-only',
      '-r',
      'tsconfig-paths/register',
      '-r',
      './src/testSupport/testKeysPreload.ts',
      'src/tasks/index.ts',
      'send-notifications',
    ],
    {
      cwd: API,
      env: {
        ...env,
        RUN_SCHEDULED_TASKS_EXTERNALLY: String(once),
        TEST_KEYSTORE_ROOT: root,
        WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
        HYPERDX_LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  sender.stdout!.on('data', chunk => (output += chunk));
  sender.stderr!.on('data', chunk => (output += chunk));
}
const ended = async () => {
  if (sender && sender.exitCode == null && sender.signalCode == null)
    await new Promise(done => sender!.once('exit', done));
};
async function until(done: () => boolean | Promise<boolean>, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Not in time. Its output: ${output}`);
    await delay(100);
  }
}

/** Store a channel and a message for it, as the API and a check do. */
async function queueMessage() {
  const { port } = server.address() as AddressInfo;
  const { _id } = await createTestWebhook({
    team,
    name: 'Receiver',
    service: 'generic',
    url: `http://127.0.0.1:${port}/`,
    body: '{"title":"{{title}}"}',
  });
  const [problem, now] = [newId(), new Date()];
  await transaction(async db => {
    await openProblems(
      team,
      alertId,
      [{ id: problem, group: '', title: 'Problem', openedAt: now }],
      db,
    );
    await announce(
      team,
      alertId,
      { id: newId(), combined: false },
      [problem],
      {
        title: 'Problem',
        body: 'Problem body',
        link: 'https://clicksec.example/alerts/1',
        details: {
          state: AlertState.ALERT,
          startTime: 1000,
          endTime: 61_000,
          alertId,
          isGrouped: false,
        },
      },
      [
        {
          channelId: _id,
          channelName: 'Receiver',
          channelKind: WebhookService.Generic,
        },
      ],
      now,
      db,
    );
  });
}

describe('the sender in a process of its own', () => {
  beforeAll(async () => {
    await connectDB();
    await prepareNotificationStorage();
  }, 90_000);
  beforeEach(async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'clicksec-test-keys-'));
    root = path.join(parent, 'keystore');
    received = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        received.push(body);
        res.end();
      });
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  });
  afterEach(async () => {
    sender?.kill('SIGKILL');
    await ended();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(path.dirname(root), { recursive: true });
    await clearDBCollections();
  });
  afterAll(closeDB);

  it('opens a channel that the API has stored', async () => {
    await installTestSecretStore(root);
    await queueMessage();
    startSender({ once: true });
    await ended();
    expect(
      (await listAlertDeliveries(team, alertId)).map(one => [
        one.state,
        one.resultCode,
      ]),
    ).toEqual([['sent', null]]);
    expect(received).toEqual(['{"title":"Problem"}']);
  }, 90_000);

  it('starts without the key, says so once, and sends as soon as it is there', async () => {
    await installTestSecretStore(root);
    await queueMessage();
    await rename(root, `${root}-away`);
    startSender({ once: false });
    const missing = 'The encryption key cannot be loaded';
    await until(() => output.includes(missing));
    await until(async () => {
      const [one] = await listAlertDeliveries(team, alertId);
      return one.state === 'queued' && one.resultCode === 'SECRET_UNREADABLE';
    });
    // Three more looks for a message.
    await delay(6_500);
    expect(output.split(missing)).toHaveLength(2);

    // The next try would be a minute after the first.
    await rename(`${root}-away`, root);
    await until(() => received.length > 0, 20_000);
    expect(received).toEqual(['{"title":"Problem"}']);
    // What the process writes can arrive after what it sends.
    await until(
      () => output.includes('The encryption key is loaded now'),
      10_000,
    );
    sender!.kill('SIGTERM');
    await ended();
    expect(sender!.exitCode).toBe(0);
  }, 150_000);
});
