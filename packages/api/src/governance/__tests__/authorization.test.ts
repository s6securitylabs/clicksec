import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { UserRole } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import { auditReason } from '@/governance/audit';
import { authorizeRequest } from '@/middleware/permissions';
import PrivilegedAudit from '@/models/privilegedAudit';
import User from '@/models/user';

jest.mock('@/models/privilegedAudit', () => ({
  __esModule: true,
  default: { create: jest.fn(), updateOne: jest.fn() },
}));

const create = jest.mocked(PrivilegedAudit.create);
const update = jest.mocked(PrivilegedAudit.updateOne);
beforeEach(() => {
  jest.resetAllMocks();
  create.mockImplementation(async () => []);
  update.mockResolvedValue({
    acknowledged: true,
    matchedCount: 1,
    modifiedCount: 1,
    upsertedCount: 0,
    upsertedId: new mongoose.Types.ObjectId(),
  });
});

function app(role: UserRole) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => {
    req.user = new User({
      team: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      role,
    });
    next();
  });
  instance.use(authorizeRequest);
  instance.all('*', (_req, res) => res.json({ mutated: true }));
  return instance;
}

it('blocks viewer mutations before executing the handler and durably audits denial', async () => {
  const result = await supertest(app('viewer'))
    .post('/cases')
    .send({ secret: 'never-copy' })
    .expect(403);
  expect(result.body.mutated).toBeUndefined();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      role: 'viewer',
      outcome: 'pending',
      permission: 'investigation:write',
    }),
  );
  expect(JSON.stringify(create.mock.calls)).not.toContain('never-copy');
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
    expect.objectContaining({
      $set: expect.objectContaining({ outcome: 'denied', statusCode: 403 }),
    }),
    { session: undefined },
  );
});

it('allows POST search for viewers and case changes for analysts', async () => {
  await supertest(app('viewer')).post('/api/v2/search').expect(200);
  expect(create).not.toHaveBeenCalled();
  await supertest(app('analyst')).post('/cases').expect(200);
  expect(create).toHaveBeenCalledTimes(1);
});

it('fails closed before privileged mutation when audit storage is unavailable', async () => {
  create.mockImplementation(() => {
    throw new Error('database unavailable');
  });
  const result = await supertest(app('owner'))
    .post('/fleet-config/rollouts')
    .expect(503);
  expect(result.body.mutated).toBeUndefined();
});

it('does not trust a client role header or an unknown write endpoint', async () => {
  await supertest(app('viewer'))
    .post('/team/name')
    .set('X-ClickSec-Role', 'owner')
    .expect(403);
  await supertest(app('owner')).post('/new-secret-write').expect(403);
});

describe('an address written in another way', () => {
  // supertest and browsers tidy up an address, so ask with plain HTTP.
  async function get(role: UserRole, path: string) {
    const instance = express();
    instance.use((req, _res, next) => {
      req.user = new User({ team: 'aaaaaaaaaaaaaaaaaaaaaaaa', role });
      next();
    });
    const router = express.Router();
    router.all('*', (_req, res) => res.json({ reached: true }));
    // As in api-app.ts: the check sits behind the prefix of each router.
    for (const prefix of ['/team', '/webhooks', '/pipelines', '/governance'])
      instance.use(prefix, authorizeRequest, router);
    const external = express.Router();
    external.use('/webhooks', authorizeRequest, router);
    external.use('/dashboards', authorizeRequest, router);
    instance.use('/api/v2', external);
    const server = createServer(instance).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const asked = request({ host: '127.0.0.1', port, path }).end();
      const [response] = await once(asked, 'response');
      response.resume();
      await once(response, 'end');
      return response.statusCode;
    } finally {
      server.close();
    }
  }

  const guarded = [
    '/team/invitations',
    '/team/enrollment-tokens',
    '/webhooks',
    '/pipelines/secrets',
    '/governance/audit',
    '/api/v2/webhooks',
  ];
  const forms: [string, (path: string) => string][] = [
    ['plain', path => path],
    ['a full address', path => `http://clicksec.example${path}`],
    ['a full address in capitals', path => `HTTP://X${path.toUpperCase()}`],
    ['a fragment', path => `${path}#x`],
    ['a fragment and a query', path => `${path}?a=1#x`],
    ['a slash and a fragment', path => `${path}/#x`],
    [
      'a backslash and a fragment',
      path => `${path.replace(/\/(\w+)$/, '\\$1')}#x`,
    ],
  ];
  it.each(forms)(
    'with %s gives a viewer nothing more',
    async (_form, write) => {
      for (const path of guarded) {
        // Also fine: Node.js refuses the address (400), or no router takes it.
        expect([400, 403, 404]).toContain(await get('viewer', write(path)));
      }
    },
  );
  it.each(forms.slice(0, 6))(
    'with %s still works for an owner, and for what a viewer may read',
    async (_form, write) => {
      expect(await get('owner', write('/team/invitations'))).toBe(200);
      expect(await get('viewer', write('/api/v2/dashboards'))).toBe(200);
      expect(await get('viewer', write('/pipelines/abc'))).toBe(200);
    },
  );
});

it('redacts sensitive reason text and keeps plain operational reasons', () => {
  expect(auditReason('Rotate after staff departure')).toBe(
    'Rotate after staff departure',
  );
  expect(auditReason('password=exposed')).not.toContain('exposed');
  expect(auditReason('https://user:secret@example.test')).not.toContain(
    'example.test',
  );
});
