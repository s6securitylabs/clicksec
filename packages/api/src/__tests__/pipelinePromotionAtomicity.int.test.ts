import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import mongoose from 'mongoose';

import {
  createPromotionSigner,
  generateTargetIdentity,
  importBody,
  makePromotionBundle,
  PromotionAgeCrypto,
  promotionDefinition,
  TARGET_DEPLOYMENT,
  trustPromotionSigner,
} from '@/__tests__/pipelinePromotionTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { DeploymentTrustModel } from '@/models/deploymentTrust';
import { PipelineModel } from '@/models/pipeline';
import { PipelineBundleImportModel } from '@/models/pipelineBundleImport';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import { VersionHistoryModel } from '@/models/versionHistory';
import { PipelineBundleTransportSchema } from '@/pipelines/bundleSchema';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  dispatchPreviewJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';

jest.mock('@/pipelines/preview', () => {
  const actual = jest.requireActual('@/pipelines/preview');
  return { ...actual, dispatchPreviewJob: jest.fn() };
});

const acceptedPreview: PreviewRunnerResult = {
  schemaVersion: 1,
  collectorVersion: 'v0.167.0',
  summary: { received: 1, kept: 1, dropped: 0 },
  results: [
    {
      id: 'import-1',
      status: 'kept',
      before: { id: 'import-1', body: 'security event' },
      after: { id: 'import-1', body: 'security event' },
      diff: [],
      diagnostics: [],
    },
  ],
  diagnostics: [],
};

describe('pipeline promotion atomicity and rollback', () => {
  const server = getServer();
  const age = new PromotionAgeCrypto();
  const signer = createPromotionSigner();
  let keyRoot = '';

  beforeAll(async () => {
    keyRoot = await mkdtemp(path.join(tmpdir(), 'clicksec-import-atomic-'));
    const keys = new LocalPipelineKeyStore({
      rootDir: keyRoot,
      generateAgeIdentity: generateTargetIdentity,
    });
    await keys.initialize();
    setPipelineCryptoRuntimeForTests({ age, keys, secretMemory: age });
    await server.start();
    await Promise.all([
      DeploymentIdentityModel.init(),
      DeploymentTrustModel.init(),
      PipelineBundleImportModel.init(),
      PipelineModel.init(),
      PipelineSecretModel.init(),
      VersionHistoryModel.init(),
    ]);
  });

  beforeEach(async () => {
    jest.mocked(dispatchPreviewJob).mockResolvedValue(acceptedPreview);
    await DeploymentIdentityModel.create({
      singleton: 'deployment',
      deploymentId: TARGET_DEPLOYMENT,
      nextSequence: 1,
    });
  });

  afterEach(async () => {
    const database = mongoose.connection.db;
    if (database != null) {
      for (const model of [
        PipelineModel,
        VersionHistoryModel,
        PipelineSecretModel,
        PipelineBundleImportModel,
      ]) {
        await database.command({
          collMod: model.collection.collectionName,
          validator: {},
          validationLevel: 'off',
        });
      }
    }
    jest.clearAllMocks();
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
    await rm(keyRoot, { recursive: true, force: true });
  });

  it.each([
    ['pipeline', PipelineModel],
    ['history', VersionHistoryModel],
    ['managed secret', PipelineSecretModel],
    ['receipt', PipelineBundleImportModel],
  ])(
    'leaves zero partial state when the %s write fails',
    async (_label, model) => {
      const { agent } = await getLoggedInAgent(server);
      await trustPromotionSigner(agent, signer).expect(201);
      const database = mongoose.connection.db;
      if (database == null) throw new Error('Expected MongoDB');
      await database.command({
        collMod: model.collection.collectionName,
        validator: { requiredMissingField: { $exists: true } },
        validationLevel: 'strict',
      });
      await agent
        .post('/pipelines/bundles/imports')
        .send(importBody(await makePromotionBundle(signer)))
        .expect(500);
      expect(await PipelineModel.countDocuments({})).toBe(0);
      expect(await VersionHistoryModel.countDocuments({})).toBe(0);
      expect(await PipelineSecretModel.countDocuments({})).toBe(0);
      expect(await PipelineBundleImportModel.countDocuments({})).toBe(0);
    },
  );

  it('imports an expected-version update, rolls back exact bytes, and idempotently replays the receipt', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const first = await makePromotionBundle(signer, { sequence: 31 });
    const firstImport = await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(first))
      .expect(201);
    const pipelineId = firstImport.body.pipelineId;
    const initialHistory = await VersionHistoryModel.findOne({
      entityId: pipelineId,
      version: 1,
    })
      .lean()
      .orFail();
    const second = await makePromotionBundle(signer, {
      sequence: 32,
      definition: promotionDefinition('Imported update', 2),
    });
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(second, 1))
      .expect(201)
      .expect(response => {
        expect(response.body).toMatchObject({
          pipelineId,
          pipelineVersion: 2,
        });
      });
    const secondBundleId = PipelineBundleTransportSchema.parse(
      JSON.parse(second.toString()) as unknown,
    ).payload.bundleId;
    const bindingsBeforeRollback = (
      await PipelineBundleImportModel.findOne({ bundleId: secondBundleId })
        .lean()
        .orFail()
    ).secretBindings;
    await agent
      .post(`/pipelines/${pipelineId}/rollbacks`)
      .send({ expectedVersion: 2, targetVersion: 1 })
      .expect(200)
      .expect(response => expect(response.body.version).toBe(3));
    const rollbackHistory = await VersionHistoryModel.findOne({
      entityId: pipelineId,
      version: 3,
    })
      .lean()
      .orFail();
    expect(JSON.stringify(rollbackHistory.after)).toBe(
      JSON.stringify(initialHistory.after),
    );
    expect(
      (
        await PipelineBundleImportModel.findOne({ bundleId: secondBundleId })
          .lean()
          .orFail()
      ).secretBindings,
    ).toEqual(bindingsBeforeRollback);
    const beforeRepeat = await PipelineModel.findById(pipelineId)
      .lean()
      .orFail();
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(second, 1))
      .expect(200);
    expect(await PipelineModel.findById(pipelineId).lean()).toMatchObject({
      version: beforeRepeat.version,
      name: beforeRepeat.name,
    });
  });
});
