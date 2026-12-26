import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import {
  DeploymentIdentityModel,
  PipelineBundleExportModel,
} from '@/models/deploymentIdentity';
import { PipelineModel } from '@/models/pipeline';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import Team from '@/models/team';
import { parseAndVerifyBundleTransport } from '@/pipelines/bundles';
import {
  fingerprintAgeRecipient,
  PipelineBundleTransportSchema,
} from '@/pipelines/bundleSchema';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';
import {
  createTeamSession,
  FakeBundleAgeCrypto,
  generateBundleIdentity,
  pipelineDefinition,
  SECRET_VALUE,
  TARGET_DEPLOYMENT,
  TARGET_RECIPIENT,
} from '@/routers/api/__tests__/pipelineBundleTestUtils';
import logger from '@/utils/logger';

describe('pipeline bundle export API', () => {
  const server = getServer();
  const age = new FakeBundleAgeCrypto();
  let keys: LocalPipelineKeyStore;

  beforeAll(async () => {
    keys = new LocalPipelineKeyStore({
      rootDir: await mkdtemp(path.join(tmpdir(), 'clicksec-bundle-test-')),
      generateAgeIdentity: generateBundleIdentity,
    });
    await keys.initialize();
    setPipelineCryptoRuntimeForTests({ age, keys, secretMemory: age });
    await server.start();
    await Promise.all([
      DeploymentIdentityModel.init(),
      PipelineBundleExportModel.init(),
      PipelineModel.init(),
      PipelineSecretModel.init(),
    ]);
  });

  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());
  const request = (version: number, managedSecretBindings: unknown[] = []) => ({
    version: 1,
    targetDeploymentId: TARGET_DEPLOYMENT,
    targetRecipient: TARGET_RECIPIENT,
    targetRecipientFingerprint: fingerprintAgeRecipient(TARGET_RECIPIENT),
    managedSecretBindings,
  });

  it('requires authentication and derives the team, pipeline, and exact version', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...pipelineDefinition('Exact pipeline', 'EXACT_ENV'),
    });
    await getAgent(server)
      .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
      .send(request(1))
      .expect(401);

    const other = await Team.create({ name: 'Other bundle team' });
    const otherAgent = await createTeamSession(server, other._id.toString());
    await otherAgent
      .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
      .send(request(1))
      .expect(404);
    await agent
      .post(`/pipelines/${pipeline._id}/versions/2/bundle`)
      .send(request(2))
      .expect(404);
    expect(await PipelineBundleExportModel.countDocuments({})).toBe(0);
  });
  it('streams a canonical signed attachment without exporting env values', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...pipelineDefinition('Export pipeline', 'ENV_ONLY_PASSWORD'),
    });
    const response = await agent
      .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
      .send(request(1))
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(response.headers['content-type']).toMatch(
      /^application\/vnd\.clicksec\.pipeline-bundle\+json/,
    );
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="pipeline-[a-f0-9]+-v1-[a-f0-9-]+\.clicksec-bundle\.json"$/,
    );
    const rawValue: unknown = response.body;
    if (!Buffer.isBuffer(rawValue)) throw new Error('Expected buffer response');
    const raw = rawValue;
    expect(raw.byteLength).toBeLessThanOrEqual(512 * 1024);
    expect(raw.toString()).not.toContain(SECRET_VALUE);
    expect(raw.toString()).not.toContain(team._id.toString());

    const parsed = PipelineBundleTransportSchema.parse(
      JSON.parse(raw.toString()) as unknown,
    );
    const verified = await parseAndVerifyBundleTransport(raw, {
      resolveSigner: async signer => Buffer.from(signer.publicKey, 'base64url'),
      expectedTargetDeploymentId: TARGET_DEPLOYMENT,
      expectedRecipientFingerprint: fingerprintAgeRecipient(TARGET_RECIPIENT),
      now: new Date(parsed.payload.createdAt),
    });
    const inner = JSON.parse(
      age
        .decryptBundle(
          Buffer.from(verified.payload.ciphertext.value, 'base64url'),
        )
        .toString(),
    );
    expect(inner.pipeline.sources[0].sasl.password.secretRef).toEqual({
      kind: 'env',
      name: 'ENV_ONLY_PASSWORD',
    });
    expect(inner.managedSecrets).toEqual([]);
  });

  it('accepts the serialized App export request through the strict HTTP schema', async () => {
    const appExportPanel = await readFile(
      path.resolve(
        __dirname,
        '../../../../../app/src/pipelines/PipelineBundleExportPanel.tsx',
      ),
      'utf8',
    );
    expect(appExportPanel).toContain('managedSecretBindings: []');
    expect(appExportPanel).not.toContain('managedSecrets: []');

    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...pipelineDefinition('App contract pipeline', 'APP_CONTRACT_ENV'),
    });

    await agent
      .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
      .send(request(1))
      .expect(200);
  });

  it('decrypts only team-owned managed secrets bound to referenced env names and zeroes buffers', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    try {
      const { agent, team } = await getLoggedInAgent(server);
      const pipeline = await PipelineModel.create({
        team: team._id,
        ...pipelineDefinition('Secret pipeline', 'BOUND_PASSWORD'),
      });
      const key = await keys.getActiveRecipient();
      const ciphertext = await age.encrypt(Buffer.from(SECRET_VALUE));
      const secret = await PipelineSecretModel.create({
        team: team._id,
        name: 'Bound password',
        ciphertext,
        keyId: key.id,
        version: 1,
      });
      const unreferenced = await PipelineSecretModel.create({
        team: team._id,
        name: 'Unreferenced password',
        ciphertext,
        keyId: key.id,
        version: 1,
      });
      const foreignTeam = await Team.create({ name: 'Foreign secret team' });
      const foreignSecret = await PipelineSecretModel.create({
        team: foreignTeam._id,
        name: 'Foreign password',
        ciphertext,
        keyId: key.id,
        version: 1,
      });

      const rejected = await agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(
          request(1, [
            { referenceName: 'NOT_REFERENCED', secretId: unreferenced._id },
          ]),
        )
        .expect(400);
      expect(rejected.text).not.toContain(SECRET_VALUE);
      const decryptCount = age.decrypted.length;
      await agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(
          request(1, [
            {
              referenceName: 'BOUND_PASSWORD',
              secretId: foreignSecret._id,
            },
          ]),
        )
        .expect(404);
      expect(age.decrypted).toHaveLength(decryptCount);

      const response = await agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(
          request(1, [
            { referenceName: 'BOUND_PASSWORD', secretId: secret._id },
          ]),
        )
        .expect(200);
      expect(JSON.stringify(response.body)).not.toContain(SECRET_VALUE);
      expect(age.decrypted.at(-1)?.every(byte => byte === 0)).toBe(true);
      expect(
        JSON.stringify(spies.flatMap(spy => spy.mock.calls).flat()),
      ).not.toContain(SECRET_VALUE);
      expect(
        JSON.stringify(await PipelineBundleExportModel.find({}).lean()),
      ).not.toContain(SECRET_VALUE);
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it('allocates unique monotonic sequences and audit metadata atomically under concurrency', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...pipelineDefinition('Concurrent pipeline', 'CONCURRENT_ENV'),
    });
    const responses = await Promise.all([
      agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(request(1))
        .expect(200),
      agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(request(1))
        .expect(200),
    ]);
    const audits = await PipelineBundleExportModel.find({}).sort({
      sequence: 1,
    });
    expect(audits.map(audit => audit.sequence)).toEqual([1, 2]);
    expect(new Set(audits.map(audit => audit.bundleId)).size).toBe(2);
    for (const response of responses) {
      const raw = Buffer.from(JSON.stringify(response.body));
      const transport = PipelineBundleTransportSchema.parse(response.body);
      const audit = audits.find(
        candidate => candidate.bundleId === transport.payload.bundleId,
      );
      expect(audit).toMatchObject({
        pipelineVersion: 1,
        pipelineHash: transport.payload.pipeline.hash,
        ciphertextDigest: transport.payload.ciphertext.digest,
        bundleDigest: `sha256:${createHash('sha256')
          .update(raw)
          .digest('base64url')}`,
      });
    }
    expect(
      (await DeploymentIdentityModel.findOne({ singleton: 'deployment' }))
        ?.nextSequence,
    ).toBe(3);
  });
});
