import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import {
  DeploymentIdentityModel,
  PipelineBundleExportModel,
} from '@/models/deploymentIdentity';
import { DeploymentTrustModel } from '@/models/deploymentTrust';
import { PipelineModel } from '@/models/pipeline';
import { PipelineBundleImportModel } from '@/models/pipelineBundleImport';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import Team from '@/models/team';
import { VersionHistoryModel } from '@/models/versionHistory';
import { PipelinePreviewError } from '@/pipelines/errors';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  dispatchPreviewJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';
import { createTeamSession } from '@/routers/api/__tests__/pipelineBundleTestUtils';
import { StatusCode } from '@/utils/errors';

jest.mock('@/pipelines/preview', () => {
  const actual = jest.requireActual('@/pipelines/preview');
  return { ...actual, dispatchPreviewJob: jest.fn() };
});

const previewResult: PreviewRunnerResult = {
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

describe('ordered pipeline bundle promotion', () => {
  const server = getServer();
  const age = new PromotionAgeCrypto();
  const signer = createPromotionSigner();
  let keyRoot = '';

  beforeAll(async () => {
    keyRoot = await mkdtemp(path.join(tmpdir(), 'clicksec-promotion-'));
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
      PipelineBundleExportModel.init(),
      PipelineBundleImportModel.init(),
      PipelineModel.init(),
      PipelineSecretModel.init(),
      VersionHistoryModel.init(),
    ]);
  });

  beforeEach(async () => {
    jest.mocked(dispatchPreviewJob).mockResolvedValue(previewResult);
    await DeploymentIdentityModel.create({
      singleton: 'deployment',
      deploymentId: TARGET_DEPLOYMENT,
      nextSequence: 1,
    });
  });

  afterEach(async () => {
    jest.clearAllMocks();
    age.decryptCalls = 0;
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
    await rm(keyRoot, { recursive: true, force: true });
  });

  const zeroImportedState = async () => {
    expect(await PipelineModel.countDocuments({})).toBe(0);
    expect(await PipelineSecretModel.countDocuments({})).toBe(0);
    expect(await VersionHistoryModel.countDocuments({})).toBe(0);
    expect(await PipelineBundleImportModel.countDocuments({})).toBe(0);
  };

  it('derives target team from the session and gates trust/signature/target/time before decrypt', async () => {
    const { agent } = await getLoggedInAgent(server);
    const valid = await makePromotionBundle(signer);

    await getAgent(server)
      .post('/pipelines/bundles/imports')
      .send(importBody(valid))
      .expect(401);
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(Buffer.from('{"not":"canonical"}\n')))
      .expect(400);
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(valid))
      .expect(403);
    expect(age.decryptCalls).toBe(0);

    await trustPromotionSigner(agent, signer).expect(201);
    const badSignature = Buffer.from(valid);
    badSignature[badSignature.byteLength - 4] ^= 1;
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(badSignature))
      .expect(400);
    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            targetDeploymentId: '99999999-9999-4999-8999-999999999999',
          }),
        ),
      )
      .expect(400);
    const past = new Date(Date.now() - 20 * 60 * 1000);
    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            createdAt: past,
            expiresAt: new Date(past.getTime() + 60_000),
          }),
        ),
      )
      .expect(400);
    expect(age.decryptCalls).toBe(0);
    await zeroImportedState();
  });

  it('runs real preview before one import transaction and returns exact repeats without decrypt', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const bundle = await makePromotionBundle(signer, {
      sourceTeamProvenance:
        'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });

    const preview = await agent
      .post('/pipelines/bundles/imports/preview')
      .send(importBody(bundle))
      .expect(200);
    expect(preview.body).toMatchObject({ status: 'ready' });
    expect(await PipelineModel.countDocuments({})).toBe(0);
    expect(dispatchPreviewJob).toHaveBeenCalledTimes(1);

    const imported = await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(bundle))
      .expect(201);
    expect(imported.body).toMatchObject({
      bundleId: expect.any(String),
      pipelineVersion: 1,
      targetTeamId: team._id.toString(),
      sourceTeamProvenance:
        'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    expect(await PipelineModel.countDocuments({ team: team._id })).toBe(1);
    expect(await PipelineSecretModel.countDocuments({ team: team._id })).toBe(
      1,
    );
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
    const decryptsAfterImport = age.decryptCalls;
    const repeated = await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(bundle))
      .expect(200);
    expect(repeated.body).toEqual(imported.body);
    expect(age.decryptCalls).toBe(decryptsAfterImport);
    expect(await PipelineBundleImportModel.countDocuments({})).toBe(1);
  });

  it('refuses a bundle that would add a lake-firehose destination', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const definition = promotionDefinition('Imported lake pipeline');
    const bundle = await makePromotionBundle(signer, {
      definition: {
        ...definition,
        destinations: [
          {
            destinationId: definition.destinations[0].destinationId,
            name: 'gateway',
            kind: 'lake-firehose',
            enabled: true,
            signals: ['logs'],
            brokers: ['tls://kafka.example.test:9093'],
          },
        ],
      } as never,
    });
    const refused = await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(bundle))
      .expect(400);
    expect(JSON.stringify(refused.body)).toContain('lake-firehose');
    await zeroImportedState();
  });

  it('reports a duplicate target pipeline name as validation rather than a replay collision', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await PipelineModel.create({
      ...promotionDefinition('Imported pipeline'),
      team: team._id,
    });
    await trustPromotionSigner(agent, signer).expect(201);

    const rejected = await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(await makePromotionBundle(signer)))
      .expect(400);

    expect(rejected.body).toEqual({
      message: 'PipelineValidationError',
    });
    expect(await PipelineModel.countDocuments({ team: team._id })).toBe(1);
    expect(await PipelineSecretModel.countDocuments({ team: team._id })).toBe(
      0,
    );
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      0,
    );
    expect(
      await PipelineBundleImportModel.countDocuments({ team: team._id }),
    ).toBe(0);
  });

  it('rejects same bundle id or signer sequence with different signed bytes before decrypt', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const bundleId = '11111111-1111-4111-8111-111111111111';
    const first = await makePromotionBundle(signer, { bundleId, sequence: 7 });
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(first))
      .expect(201);
    const decrypts = age.decryptCalls;
    const collision = await makePromotionBundle(signer, {
      bundleId,
      sequence: 7,
      definition: promotionDefinition('Different signed bytes'),
    });
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(collision))
      .expect(409);
    expect(age.decryptCalls).toBe(decrypts);
    expect(await PipelineBundleImportModel.countDocuments({})).toBe(1);
  });

  it('keeps trust team-scoped and rejects revoked signers before private-key use', async () => {
    const { agent } = await getLoggedInAgent(server);
    const otherTeam = await Team.create({ name: 'Other import target' });
    const otherAgent = await createTeamSession(
      server,
      otherTeam._id.toString(),
    );
    const bundle = await makePromotionBundle(signer);
    await trustPromotionSigner(agent, signer, 'revoked').expect(201);
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(bundle))
      .expect(403);
    await otherAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(bundle))
      .expect(403);
    expect(age.decryptCalls).toBe(0);
    await zeroImportedState();
  });

  it('decrypts before inner/compiler/capability/preview rejection and leaves zero state', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 41,
            inner: { version: 1, pipeline: {}, managedSecrets: [] },
          }),
        ),
      )
      .expect(400);
    expect(age.decryptCalls).toBe(1);

    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 42,
            compilerVersion: 'clicksec-pipeline-compiler/v2',
          }),
        ),
      )
      .expect(400);
    expect(age.decryptCalls).toBe(2);

    const metricsOnly = {
      schemaVersion: 1 as const,
      version: 1,
      name: 'Unsupported import capability',
      enabled: true,
      target: { role: 'gateway' as const },
      sources: [
        {
          name: 'host-in',
          kind: 'hostmetrics' as const,
          scrapers: ['cpu' as const],
        },
      ],
      processors: [],
      routes: [{ from: 'host-in', to: 'primary' }],
      destinations: [{ name: 'primary', kind: 'clickhouse-team' as const }],
    };
    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 43,
            definition: metricsOnly,
            inner: {
              version: 1,
              pipeline: metricsOnly,
              managedSecrets: [],
            },
          }),
        ),
      )
      .expect(400);
    expect(age.decryptCalls).toBe(3);

    jest
      .mocked(dispatchPreviewJob)
      .mockRejectedValueOnce(
        new PipelinePreviewError(
          'runner_unavailable',
          'Preview unavailable',
          StatusCode.SERVICE_UNAVAILABLE,
        ),
      );
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(await makePromotionBundle(signer, { sequence: 44 })))
      .expect(503);
    expect(age.decryptCalls).toBe(4);
    await zeroImportedState();
  });

  it('makes revoked signer trust terminal while retired trust still verifies', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer, 'retired').expect(201);
    await agent
      .post('/pipelines/bundles/imports')
      .send(importBody(await makePromotionBundle(signer, { sequence: 51 })))
      .expect(201);
    await trustPromotionSigner(agent, signer, 'revoked').expect(201);
    await trustPromotionSigner(agent, signer, 'active').expect(409);
  });

  it('bounds malformed trust keys and conflicting signer key identities', async () => {
    const { agent } = await getLoggedInAgent(server);
    await agent
      .post('/pipelines/bundles/trust')
      .send({
        sourceDeploymentId: '88888888-8888-4888-8888-888888888888',
        signerKeyId: signer.keyId,
        signerFingerprint: signer.fingerprint,
        signerPublicKey: Buffer.from('not-ed25519-der').toString('base64url'),
        state: 'active',
      })
      .expect(403);
    expect(await DeploymentTrustModel.countDocuments({})).toBe(0);

    await trustPromotionSigner(agent, signer).expect(201);
    const conflicting = createPromotionSigner();
    await agent
      .post('/pipelines/bundles/trust')
      .send({
        sourceDeploymentId: '88888888-8888-4888-8888-888888888888',
        signerKeyId: signer.keyId,
        signerFingerprint: conflicting.fingerprint,
        signerPublicKey: conflicting.publicDer.toString('base64url'),
        state: 'active',
      })
      .expect(409);
    expect(await DeploymentTrustModel.countDocuments({})).toBe(1);
  });
});
