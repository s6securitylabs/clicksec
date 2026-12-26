import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import Team from '@/models/team';
import User from '@/models/user';
import {
  type GeneratedAgeIdentity,
  LocalPipelineKeyStore,
} from '@/pipelines/keys';
import {
  rotatePipelineRecipientKey,
  setPipelineCryptoRuntimeForTests,
} from '@/pipelines/secrets';
import logger from '@/utils/logger';

const TEAM_A_VALUE = 'MANAGED-SECRET-TEAM-A-PLAINTEXT-CANARY';
const TEAM_A_REPLACEMENT = 'MANAGED-SECRET-TEAM-A-ROTATED-CANARY';
const TEAM_B_VALUE = 'MANAGED-SECRET-TEAM-B-PLAINTEXT-CANARY';

class FakeAgeCrypto {
  encryptCount = 0;
  failAtEncrypt: number | undefined;

  async encrypt(input: Buffer, recipientPath: string): Promise<Buffer> {
    this.encryptCount += 1;
    if (this.encryptCount === this.failAtEncrypt) {
      throw new Error('injected sanitized crypto failure');
    }
    const mask = createHash('sha256')
      .update(path.basename(recipientPath, '.pub'))
      .digest()[0];
    return Buffer.from(input.map(byte => byte ^ mask));
  }

  async decrypt(input: Buffer, identityPath: string): Promise<Buffer> {
    const mask = createHash('sha256')
      .update(path.basename(identityPath, '.key'))
      .digest()[0];
    return Buffer.from(input.map(byte => byte ^ mask));
  }
}

const makeIdentityGenerator = () => {
  let generation = 0;
  return async (): Promise<GeneratedAgeIdentity> => {
    generation += 1;
    return {
      identity: Buffer.from(`AGE-SECRET-KEY-1-TEST-${generation}`),
      recipient: `age1qqqqqqqqq${generation}`,
    };
  };
};

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = `managed-secret-${teamId}@example.test`;
  const password = 'disposable-managed-secret-test-password';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') throw new Error('register unavailable');
  await Reflect.apply(register, User, [
    new User({
      email,
      name: 'Managed Secret Test',
      team: teamId,
      // Managed secrets need credentials:manage, which only admins and
      // owners hold (governance/permissionPolicy.ts).
      role: 'admin',
    }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

const hash = (value: Buffer) =>
  createHash('sha256').update(value).digest('hex');

describe('managed pipeline secret API', () => {
  const server = getServer();
  const crypto = new FakeAgeCrypto();
  let keys: LocalPipelineKeyStore;

  beforeAll(async () => {
    const rootDir = await mkdtemp(
      path.join(tmpdir(), 'clicksec-managed-secrets-test-'),
    );
    keys = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: makeIdentityGenerator(),
    });
    await keys.initialize();
    setPipelineCryptoRuntimeForTests({ age: crypto, keys });
    await server.start();
    await PipelineSecretModel.init();
  });

  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('keeps create, replace, metadata, and delete write-only and team-scoped', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    try {
      const { agent: agentA, team: teamA } = await getLoggedInAgent(server);
      const teamB = await Team.create({ name: 'Managed Secret Team B' });
      const agentB = await createTeamSession(server, teamB._id.toString());

      const created = await agentA
        .post('/pipelines/secrets')
        .send({ name: 'Kafka password', value: TEAM_A_VALUE })
        .expect(201);
      expect(created.body).toMatchObject({
        name: 'Kafka password',
        version: 1,
      });
      expect(JSON.stringify(created.body)).not.toContain(TEAM_A_VALUE);
      expect(created.body).not.toHaveProperty('ciphertext');
      expect(created.body).not.toHaveProperty('value');

      const raw = await PipelineSecretModel.collection.findOne({
        team: teamA._id,
      });
      expect(raw?.ciphertext?._bsontype).toBe('Binary');
      expect(JSON.stringify(raw)).not.toContain(TEAM_A_VALUE);

      const listed = await agentA.get('/pipelines/secrets').expect(200);
      expect(listed.body).toEqual([created.body]);
      expect(await agentB.get('/pipelines/secrets').expect(200)).toMatchObject({
        body: [],
      });
      await agentA.get(`/pipelines/secrets/${created.body.id}`).expect(404);
      await agentB
        .put(`/pipelines/secrets/${created.body.id}`)
        .send({ value: TEAM_B_VALUE })
        .expect(404);
      await agentB.delete(`/pipelines/secrets/${created.body.id}`).expect(404);

      const replaced = await agentA
        .put(`/pipelines/secrets/${created.body.id}`)
        .send({ value: TEAM_A_REPLACEMENT })
        .expect(200);
      expect(replaced.body.version).toBe(2);
      expect(JSON.stringify(replaced.body)).not.toContain(TEAM_A_REPLACEMENT);
      await agentA.delete(`/pipelines/secrets/${created.body.id}`).expect(204);
      expect(await PipelineSecretModel.countDocuments({})).toBe(0);

      const capturedLogs = JSON.stringify(
        spies.flatMap(spy => spy.mock.calls).flat(),
      );
      for (const canary of [TEAM_A_VALUE, TEAM_A_REPLACEMENT, TEAM_B_VALUE]) {
        expect(capturedLogs).not.toContain(canary);
      }
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it('resumes a partially rewrapped rotation before retiring the old key', async () => {
    const { agent: agentA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Rotation Team B' });
    const agentB = await createTeamSession(server, teamB._id.toString());
    await agentA
      .post('/pipelines/secrets')
      .send({ name: 'A', value: TEAM_A_VALUE })
      .expect(201);
    await agentB
      .post('/pipelines/secrets')
      .send({ name: 'B', value: TEAM_B_VALUE })
      .expect(201);
    const before = await PipelineSecretModel.find({})
      .select('+ciphertext')
      .sort({ _id: 1 });
    const oldKeyId = before[0].keyId;
    const beforeHashes = before.map(secret => hash(secret.ciphertext));

    crypto.failAtEncrypt = crypto.encryptCount + 2;
    await expect(rotatePipelineRecipientKey()).rejects.toThrow(
      'injected sanitized crypto failure',
    );
    const partial = await PipelineSecretModel.find({})
      .select('+ciphertext')
      .sort({ _id: 1 });
    expect(new Set(partial.map(secret => secret.keyId)).size).toBe(2);

    crypto.failAtEncrypt = undefined;
    await rotatePipelineRecipientKey();
    const after = await PipelineSecretModel.find({})
      .select('+ciphertext')
      .sort({ _id: 1 });
    expect(new Set(after.map(secret => secret.keyId)).size).toBe(1);
    expect(after[0].keyId).not.toBe(oldKeyId);
    expect(after.map(secret => hash(secret.ciphertext))).not.toEqual(
      beforeHashes,
    );
    const metadata = await keys.listPublicMetadata(
      new Map([[after[0].keyId, after.length]]),
    );
    expect(metadata.find(key => key.id === oldKeyId)?.state).toBe('retired');
    expect(metadata.find(key => key.id === after[0].keyId)).toMatchObject({
      state: 'active',
      referenceCount: 2,
    });
    await keys.revokeRecipient(oldKeyId, 0);
    await keys.destroyRecipient(oldKeyId, 0);
  });
});
