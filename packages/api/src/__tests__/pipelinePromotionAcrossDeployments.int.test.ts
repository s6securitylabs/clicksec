import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  generateTargetIdentity,
  importBody,
  PromotionAgeCrypto,
  promotionDefinition,
  SOURCE_DEPLOYMENT,
  TARGET_DEPLOYMENT,
  TARGET_RECIPIENT,
} from '@/__tests__/pipelinePromotionTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { PipelineModel } from '@/models/pipeline';
import { PipelineBundleImportModel } from '@/models/pipelineBundleImport';
import {
  fingerprintAgeRecipient,
  PipelineBundleTransportSchema,
} from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  dispatchPreviewJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import type {
  SecretMemoryRequest,
  SecretMemoryResult,
} from '@/pipelines/secretMemoryProtocol';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';
import {
  generateBundleIdentity,
  TARGET_RECIPIENT as REPLACEMENT_RECIPIENT,
} from '@/routers/api/__tests__/pipelineBundleTestUtils';

jest.mock('@/pipelines/preview', () => {
  const actual = jest.requireActual('@/pipelines/preview');
  return { ...actual, dispatchPreviewJob: jest.fn() };
});

// The integration boundary uses real Ed25519 signing and separate persisted
// identities. Age itself is deliberately a fixture here; its binary needs a
// separate pinned-container proof with the production keystore paths.
class RoundTripCrypto extends PromotionAgeCrypto {
  override async run(
    request: SecretMemoryRequest,
  ): Promise<SecretMemoryResult> {
    if (request.operation === 'import') return super.run(request);
    if (request.secrets.length !== 0)
      throw new Error('unexpected managed secret');
    const inner = await canonicalizePipelineJson(
      Buffer.from(
        JSON.stringify({
          version: 1,
          pipeline: request.pipeline,
          managedSecrets: [],
        }),
      ),
    );
    try {
      return {
        operation: 'export',
        ciphertext: await this.encryptToRecipient(inner),
      };
    } finally {
      inner.fill(0);
    }
  }
}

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

describe('pipeline promotion between isolated deployment state', () => {
  const server = getServer();
  const crypto = new RoundTripCrypto();
  let roots: string[];

  beforeAll(async () => {
    roots = await Promise.all(
      [0, 1, 2].map(() =>
        mkdtemp(path.join(tmpdir(), 'clicksec-promotion-handoff-')),
      ),
    );
    await server.start();
  });
  afterAll(async () => {
    await server.stop();
    await Promise.all(
      roots.map(root => rm(root, { recursive: true, force: true })),
    );
  });
  afterEach(async () => {
    jest.clearAllMocks();
    await server.clearDBs();
  });

  it('requires separate target trust and admits old and new recipient/signer keys', async () => {
    jest.mocked(dispatchPreviewJob).mockResolvedValue(previewResult);
    const sourceKeys = new LocalPipelineKeyStore({
      rootDir: roots[0],
      generateAgeIdentity: generateTargetIdentity,
    });
    const replacementSourceKeys = new LocalPipelineKeyStore({
      rootDir: roots[1],
      generateAgeIdentity: generateTargetIdentity,
    });
    let targetGeneration = 0;
    const targetKeys = new LocalPipelineKeyStore({
      rootDir: roots[2],
      generateAgeIdentity: () =>
        targetGeneration++ === 0
          ? generateTargetIdentity()
          : generateBundleIdentity(),
    });
    await Promise.all([
      sourceKeys.initialize(),
      replacementSourceKeys.initialize(),
      targetKeys.initialize(),
    ]);
    const oldRecipient = await targetKeys.getActiveRecipient();
    const newRecipient = await targetKeys.stageRecipient();
    expect(oldRecipient.fingerprint).not.toBe(newRecipient.fingerprint);

    setPipelineCryptoRuntimeForTests({
      age: crypto,
      keys: sourceKeys,
      secretMemory: crypto,
    });
    await DeploymentIdentityModel.create({
      singleton: 'deployment',
      deploymentId: SOURCE_DEPLOYMENT,
      nextSequence: 1,
    });
    const { agent: sourceAgent, team: sourceTeam } =
      await getLoggedInAgent(server);
    const exportFromSource = async (name: string, targetRecipient: string) => {
      const pipeline = await PipelineModel.create({
        team: sourceTeam._id,
        ...promotionDefinition(name),
      });
      const response = await sourceAgent
        .post(`/pipelines/${pipeline._id}/versions/1/bundle`)
        .send({
          version: 1,
          targetDeploymentId: TARGET_DEPLOYMENT,
          targetRecipient,
          targetRecipientFingerprint: fingerprintAgeRecipient(targetRecipient),
          managedSecretBindings: [],
        })
        .expect(200);
      return Buffer.from(JSON.stringify(response.body));
    };
    const oldBundle = await exportFromSource(
      'First source pipeline',
      TARGET_RECIPIENT,
    );
    setPipelineCryptoRuntimeForTests({
      age: crypto,
      keys: replacementSourceKeys,
      secretMemory: crypto,
    });
    const newBundle = await exportFromSource(
      'Rotated source pipeline',
      REPLACEMENT_RECIPIENT,
    );
    const revokedBundle = await exportFromSource(
      'Old recipient after revocation',
      TARGET_RECIPIENT,
    );
    const oldTransport = PipelineBundleTransportSchema.parse(
      JSON.parse(oldBundle.toString()),
    );
    const newTransport = PipelineBundleTransportSchema.parse(
      JSON.parse(newBundle.toString()),
    );
    expect(oldTransport.payload.source.deploymentId).toBe(SOURCE_DEPLOYMENT);
    expect(newTransport.payload.sequence).toBe(2);
    expect(newTransport.payload.source.signer.fingerprint).not.toBe(
      oldTransport.payload.source.signer.fingerprint,
    );

    // A separate deployment begins with no source pipelines, trust, or exports.
    await server.clearDBs();
    setPipelineCryptoRuntimeForTests({
      age: crypto,
      keys: targetKeys,
      secretMemory: crypto,
    });
    await DeploymentIdentityModel.create({
      singleton: 'deployment',
      deploymentId: TARGET_DEPLOYMENT,
      nextSequence: 1,
    });
    const { agent: targetAgent, team: targetTeam } =
      await getLoggedInAgent(server);
    await targetKeys.activateRecipient(newRecipient.id);
    await targetAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(oldBundle))
      .expect(403);
    const trust = async (bundle: typeof oldTransport) =>
      targetAgent
        .post('/pipelines/bundles/trust')
        .send({
          sourceDeploymentId: bundle.payload.source.deploymentId,
          signerKeyId: bundle.payload.source.signer.keyId,
          signerFingerprint: bundle.payload.source.signer.fingerprint,
          signerPublicKey: bundle.payload.source.signer.publicKey,
          state: 'active',
        })
        .expect(201);
    await trust(oldTransport);
    const first = await targetAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(oldBundle))
      .expect(201);
    await targetAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(newBundle))
      .expect(403);
    await trust(newTransport);
    const second = await targetAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(newBundle))
      .expect(201);
    expect(first.body.targetTeamId).toBe(targetTeam._id.toString());
    expect(second.body.targetTeamId).toBe(targetTeam._id.toString());
    expect(await PipelineModel.countDocuments({ team: targetTeam._id })).toBe(
      2,
    );
    expect(
      await PipelineBundleImportModel.countDocuments({ team: targetTeam._id }),
    ).toBe(2);

    await targetKeys.revokeRecipient(oldRecipient.id, 0);
    await targetAgent
      .post('/pipelines/bundles/imports')
      .send(importBody(revokedBundle))
      .expect(400);
    expect(
      await PipelineBundleImportModel.countDocuments({ team: targetTeam._id }),
    ).toBe(2);
  });
});
