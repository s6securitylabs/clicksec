import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getLoggedInAgent, getServer } from '@/fixtures';
import {
  DeploymentIdentityModel,
  PipelineBundleExportModel,
} from '@/models/deploymentIdentity';
import { PipelineModel } from '@/models/pipeline';
import { fingerprintAgeRecipient } from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import {
  type GeneratedAgeIdentity,
  LocalPipelineKeyStore,
} from '@/pipelines/keys';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';

const TARGET_RECIPIENT =
  'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6';

const pipelineDefinition = {
  schemaVersion: 1,
  version: 1,
  name: 'Atomic export',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'gateway' }],
  destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
};

const generateIdentity = async (): Promise<GeneratedAgeIdentity> => ({
  identity: Buffer.from('AGE-SECRET-KEY-1-07A04-ATOMIC-TEST'),
  recipient: 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsad0u4',
});

describe('pipeline bundle export transaction', () => {
  const server = getServer();

  beforeAll(async () => {
    const keys = new LocalPipelineKeyStore({
      rootDir: await mkdtemp(path.join(tmpdir(), 'clicksec-bundle-atomic-')),
      generateAgeIdentity: generateIdentity,
    });
    await keys.initialize();
    const age = {
      encrypt: async (input: Buffer) => Buffer.from(input),
      decrypt: async (input: Buffer) => Buffer.from(input),
      encryptToRecipient: async (input: Buffer) => Buffer.from(input),
    };
    setPipelineCryptoRuntimeForTests({
      age,
      secretMemory: {
        run: async request => {
          if (request.operation !== 'export') throw new Error('unexpected');
          const inner = await canonicalizePipelineJson(
            Buffer.from(
              JSON.stringify({
                version: 1,
                pipeline: request.pipeline,
                managedSecrets: [],
              }),
            ),
          );
          return { operation: 'export', ciphertext: inner };
        },
      },
      keys,
    });
    await server.start();
    await Promise.all([
      DeploymentIdentityModel.init(),
      PipelineBundleExportModel.init(),
      PipelineModel.init(),
    ]);
  });

  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('rolls back the sequence when immutable audit insertion fails', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...pipelineDefinition,
    });
    const request = {
      version: 1,
      targetDeploymentId: '88888888-8888-4888-8888-888888888888',
      targetRecipient: TARGET_RECIPIENT,
      targetRecipientFingerprint: fingerprintAgeRecipient(TARGET_RECIPIENT),
      managedSecretBindings: [],
    };

    await PipelineBundleExportModel.db.db?.command({
      collMod: PipelineBundleExportModel.collection.collectionName,
      validator: { $jsonSchema: { required: ['injectedRequiredField'] } },
      validationLevel: 'strict',
    });
    try {
      await agent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send(request)
        .expect(500);
      expect(await PipelineBundleExportModel.countDocuments({})).toBe(0);
      expect(
        (await DeploymentIdentityModel.findOne({ singleton: 'deployment' }))
          ?.nextSequence,
      ).toBe(1);
    } finally {
      await PipelineBundleExportModel.db.db?.command({
        collMod: PipelineBundleExportModel.collection.collectionName,
        validator: {},
        validationLevel: 'off',
      });
    }

    const response = await agent
      .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
      .send(request)
      .expect(200);
    expect(response.body.payload.sequence).toBe(1);
    expect(await PipelineBundleExportModel.countDocuments({})).toBe(1);
  });
});
