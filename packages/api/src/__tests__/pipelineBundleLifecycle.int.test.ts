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
import {
  recordLifecycleConfigApplied,
  recordLifecycleConfigOffer,
} from '@/lifecycle/pipelineLifecycleCoordinator';
import { AgentModel } from '@/models/agent';
import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { DeploymentTrustModel } from '@/models/deploymentTrust';
import { PipelineModel } from '@/models/pipeline';
import { PipelineBundleImportModel } from '@/models/pipelineBundleImport';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import { VersionHistoryModel } from '@/models/versionHistory';
import {
  encodeDeliveryReceipt,
  encodeSwitchReceipt,
  lifecycleReceiptBridge,
} from '@/opamp/services/lifecycleReceiptService';
import type { PipelineDestination } from '@/pipelines/destinations';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  dispatchPreviewJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';

jest.mock('@/pipelines/preview', () => {
  const actual = jest.requireActual('@/pipelines/preview');
  return { ...actual, dispatchPreviewJob: jest.fn() };
});

const acceptedPreview: PreviewRunnerResult = {
  schemaVersion: 1,
  collectorVersion: 'v0.167.0',
  summary: { received: 1, kept: 1, dropped: 0 },
  results: [],
  diagnostics: [],
};
const REMOTE_ID = '40000000-0000-4000-8000-000000000001';
const FILE_ID = '40000000-0000-4000-8000-000000000002';
const ADDED_ID = '40000000-0000-4000-8000-000000000003';

const remote = (
  overrides: Partial<Extract<PipelineDestination, { kind: 'otlp-http' }>> = {},
): Extract<PipelineDestination, { kind: 'otlp-http' }> => ({
  destinationId: REMOTE_ID,
  name: 'remote',
  kind: 'otlp-http',
  enabled: true,
  signals: ['logs'],
  endpoint: 'https://otlp.example.test:4318',
  ...overrides,
});
const file = (
  overrides: Partial<Extract<PipelineDestination, { kind: 'file' }>> = {},
): Extract<PipelineDestination, { kind: 'file' }> => ({
  destinationId: FILE_ID,
  name: 'file',
  kind: 'file',
  enabled: true,
  signals: ['logs'],
  format: 'json',
  ...overrides,
});
const definition = (
  name: string,
  version = 1,
  overrides: Partial<PipelineDefinition> = {},
): PipelineDefinition =>
  parsePipelineDefinition({
    ...promotionDefinition(name, version),
    routes: [{ from: 'kafka-in', to: 'remote' }],
    destinations: [remote(), file()],
    ...overrides,
  });

const drainingMutations: Array<
  [string, (before: PipelineDefinition) => PipelineDefinition]
> = [
  [
    'remote destination add',
    before =>
      definition(before.name, 2, {
        destinations: [
          ...before.destinations,
          remote({ destinationId: ADDED_ID, name: 'added' }),
        ],
      }),
  ],
  [
    'remote destination remove',
    before =>
      definition(before.name, 2, {
        routes: [{ from: 'kafka-in', to: 'file' }],
        destinations: before.destinations.filter(item => item.kind === 'file'),
      }),
  ],
  [
    'remote destination disable',
    before =>
      definition(before.name, 2, {
        destinations: [remote({ enabled: false }), file()],
      }),
  ],
  [
    'remote destination kind',
    before =>
      definition(before.name, 2, {
        destinations: [
          {
            destinationId: REMOTE_ID,
            name: 'remote',
            kind: 'otlp-grpc',
            enabled: true,
            signals: ['logs'],
            endpoint: 'https://otlp.example.test:4318',
          },
          file(),
        ],
      }),
  ],
  [
    'remote destination endpoint',
    before =>
      definition(before.name, 2, {
        destinations: [
          remote({ endpoint: 'https://otlp-next.example.test:4318' }),
          file(),
        ],
      }),
  ],
  [
    'remote destination signals',
    before =>
      definition(before.name, 2, {
        destinations: [remote({ signals: ['logs', 'metrics'] }), file()],
      }),
  ],
  [
    'remote destination ID',
    before =>
      definition(before.name, 2, {
        destinations: [remote({ destinationId: ADDED_ID }), file()],
      }),
  ],
  [
    'pipeline disable',
    before => definition(before.name, 2, { enabled: false }),
  ],
  [
    'target role',
    before => definition(before.name, 2, { target: { role: 'edge' } }),
  ],
];

describe('pipeline bundle import lifecycle boundary', () => {
  const server = getServer();
  const age = new PromotionAgeCrypto();
  const signer = createPromotionSigner();
  let keyRoot = '';

  beforeAll(async () => {
    keyRoot = await mkdtemp(path.join(tmpdir(), 'clicksec-import-lifecycle-'));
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
      AgentModel.init(),
      PipelineBundleImportModel.init(),
      PipelineModel.init(),
      PipelineSecretModel.init(),
      PipelineLifecycleOperationModel.init(),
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
    jest.clearAllMocks();
    await server.clearDBs();
  });
  afterAll(async () => {
    await server.stop();
    await rm(keyRoot, { recursive: true, force: true });
  });

  const importedState = async (pipelineId: string) => ({
    pipeline: await PipelineModel.findById(pipelineId).lean(),
    history: await VersionHistoryModel.find({ entityId: pipelineId })
      .sort({ version: 1 })
      .lean(),
    receipts: await PipelineBundleImportModel.find({})
      .sort({ importedAt: 1 })
      .lean(),
    secrets: await PipelineSecretModel.find({})
      .select('+ciphertext')
      .sort({ _id: 1 })
      .lean(),
  });

  const registerGateway = (teamId: unknown) =>
    AgentModel.create({
      team: teamId,
      instanceUid: '10112233445566778899aabbccddeeff',
      sequenceNum: 1,
      capabilities: 1,
      role: 'gateway',
      labels: {
        'gateway-id': 'gateway-import',
        'gateway-incarnation': 'incarnation-import',
      },
      componentInventory: {
        receivers: ['otlp'],
        processors: ['batch', 'transform'],
        exporters: ['otlp_http'],
        extensions: ['file_storage', 'opamp'],
        connectors: ['clicksec_lifecycle'],
        hash: 'b'.repeat(64),
        reportedAt: new Date(),
      },
      lastSeen: new Date(),
    });

  it('selects an admitted existing-target import before pipeline, history, secret, or receipt writes', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const admitted = (endpoint: string, version = 1) =>
      definition('Admitted import', version, {
        sources: [{ name: 'otlp-in', kind: 'otlp' }],
        routes: [{ from: 'otlp-in', to: 'remote' }],
        destinations: [
          remote({
            endpoint,
            authorization: {
              secretRef: { kind: 'env', name: 'IMPORTED_PASSWORD' },
            },
          }),
        ],
      });
    const first = await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 1,
            definition: admitted('https://first.example.test:4318'),
          }),
        ),
      )
      .expect(201);
    const before = await importedState(first.body.pipelineId);
    await registerGateway(team._id);

    const secondBody = importBody(
      await makePromotionBundle(signer, {
        sequence: 2,
        definition: admitted('https://second.example.test:4318', 2),
      }),
      1,
    );
    const selected = await agent
      .post('/pipelines/bundles/imports')
      .send(secondBody)
      .expect(202);
    expect(selected.body).toMatchObject({
      reason: 'pipeline-lifecycle-selected',
      operation: { kind: 'import', state: 'quiescing' },
    });
    expect(await importedState(first.body.pipelineId)).toEqual(before);
    expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(1);

    const operation = selected.body.operation;
    await lifecycleReceiptBridge.accept(
      {
        teamId: team._id.toString(),
        gatewayId: 'gateway-import',
        incarnation: 'incarnation-import',
      },
      {
        capability: 'io.clicksec.lifecycle.v1',
        type: 'switch-receipt',
        data: encodeSwitchReceipt({
          version: 1,
          commandId: operation.commands[0].commandId,
          teamId: team._id.toString(),
          pipelineId: first.body.pipelineId,
          operationId: operation.id,
          gatewayId: 'gateway-import',
          incarnation: 'incarnation-import',
          fenceEpoch: operation.denominator.fenceEpoch,
          priorRevision: 1,
          lastOldSequence: 17,
          identityHash: 'd'.repeat(64),
          durableAt: new Date().toISOString(),
        }),
      },
    );
    await recordLifecycleConfigOffer({
      teamId: team._id.toString(),
      gatewayId: 'gateway-import',
      incarnation: 'incarnation-import',
      configHash: 'd'.repeat(64),
    });
    await recordLifecycleConfigApplied({
      teamId: team._id.toString(),
      gatewayId: 'gateway-import',
      incarnation: 'incarnation-import',
      configHash: 'd'.repeat(64),
    });
    // Applying the candidate is not enough: the import also waits until the
    // gateway reports every frozen sink durable past its last old sequence.
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'applying', active: true });
    const frozen = (await PipelineLifecycleOperationModel.findById(
      operation.id,
    ).lean())!.denominator as {
      candidate: { revision: number };
      sinks: string[];
    };
    await lifecycleReceiptBridge.accept(
      {
        teamId: team._id.toString(),
        gatewayId: 'gateway-import',
        incarnation: 'incarnation-import',
      },
      {
        capability: 'io.clicksec.lifecycle.v1',
        type: 'delivery-receipt',
        data: encodeDeliveryReceipt({
          version: 1,
          commandId: operation.commands[0].commandId,
          teamId: team._id.toString(),
          pipelineId: first.body.pipelineId,
          operationId: operation.id,
          gatewayId: 'gateway-import',
          incarnation: 'incarnation-import',
          revision: frozen.candidate.revision,
          terminalThroughSequence: 17,
          sinks: frozen.sinks,
          durableAt: new Date().toISOString(),
        }),
      },
    );
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'verifying', active: true });
    expect(await importedState(first.body.pipelineId)).toEqual(before);

    const committed = await agent
      .post('/pipelines/bundles/imports')
      .send(secondBody)
      .expect(201);
    expect(committed.body).toMatchObject({
      pipelineId: first.body.pipelineId,
      pipelineVersion: 2,
    });
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'completed', active: false });
    const after = await importedState(first.body.pipelineId);
    expect(after.pipeline).toMatchObject({ version: 2 });
    expect(after.history).toHaveLength(2);
    expect(after.receipts).toHaveLength(2);
    expect(after.secrets).toHaveLength(before.secrets.length);
  });

  it.each(drainingMutations)(
    'rejects an existing-pipeline bundle changing %s without any write',
    async (_name, mutate) => {
      const { agent } = await getLoggedInAgent(server);
      await trustPromotionSigner(agent, signer).expect(201);
      const first = await agent
        .post('/pipelines/bundles/imports')
        .send(
          importBody(
            await makePromotionBundle(signer, {
              sequence: 1,
              definition: definition('Lifecycle target'),
            }),
          ),
        )
        .expect(201);
      const before = await importedState(first.body.pipelineId);

      await agent
        .post('/pipelines/bundles/imports')
        .send(
          importBody(
            await makePromotionBundle(signer, {
              sequence: 2,
              definition: mutate(definition('Lifecycle target')),
            }),
            1,
          ),
        )
        .expect(409)
        .expect({
          message: PIPELINE_REFUSAL_MESSAGES['on-gateway'],
          reason: 'phase8-drain-required',
        });

      expect(await importedState(first.body.pipelineId)).toEqual(before);
    },
  );

  // The same changes as above, to a pipeline that was never turned on.
  it.each(drainingMutations)(
    'accepts a draft bundle changing %s, and refuses it once the draft is on',
    async (_name, mutate) => {
      const { agent } = await getLoggedInAgent(server);
      await trustPromotionSigner(agent, signer).expect(201);
      const send = async (
        next: PipelineDefinition,
        sequence: number,
        expectedVersion: number,
      ) =>
        agent
          .post('/pipelines/bundles/imports')
          .send(
            importBody(
              await makePromotionBundle(signer, { sequence, definition: next }),
              expectedVersion,
            ),
          );
      const draft = definition('Draft target', 1, { enabled: false });
      const first = await send(draft, 1, 0);
      expect(first.status).toBe(201);
      const second = await send({ ...mutate(draft), enabled: false }, 2, 1);
      expect(second).toMatchObject({
        status: 201,
        body: { pipelineVersion: 2 },
      });
      const { pipelineId } = first.body;

      const current = await agent.get(`/pipelines/${pipelineId}`).expect(200);
      const { id: _i, createdAt: _c, updatedAt: _u, ...saved } = current.body;
      await agent
        .put(`/pipelines/${pipelineId}`)
        .send({
          ...saved,
          enabled: true,
          target: { role: 'gateway' },
          destinations: [remote(), file()],
          routes: draft.routes,
        })
        .expect(200);
      const before = await importedState(pipelineId);
      expect(before.history).toHaveLength(3);
      expect(
        await send({ ...mutate(draft), version: 3, enabled: false }, 3, 3),
      ).toMatchObject({
        status: 409,
        body: { reason: 'phase8-drain-required' },
      });
      expect(await importedState(pipelineId)).toEqual(before);
    },
  );

  it('imports routes with a condition, first and as an update', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const conditional = (values: string[], version = 1) =>
      definition('Conditional import', version, {
        enabled: false,
        routes: [
          {
            from: 'kafka-in',
            to: 'remote',
            when: { scope: 'record', attribute: 'service.name', values },
            continueMatching: false,
          },
          { from: 'kafka-in', to: 'file', continueMatching: true },
        ],
      });
    let pipelineId = '';
    for (const [index, next] of [
      conditional(['sshd']),
      conditional(['sshd', 'sudo'], 2),
    ].entries()) {
      const imported = await agent
        .post('/pipelines/bundles/imports')
        .send(
          importBody(
            await makePromotionBundle(signer, {
              sequence: index + 1,
              definition: next,
            }),
            index,
          ),
        )
        .expect(201);
      pipelineId = imported.body.pipelineId;
      const stored = await agent.get(`/pipelines/${pipelineId}`).expect(200);
      expect(stored.body.routes).toEqual(next.routes);
    }
    expect((await importedState(pipelineId)).history).toHaveLength(2);
  });

  it('allows queue-preserving renames and reordering with stable remote identities', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const first = await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 1,
            definition: definition('Queue preserving'),
          }),
        ),
      )
      .expect(201);
    const secretId = (
      await PipelineSecretModel.findOne({}).lean().orFail()
    )._id.toString();
    const before = definition('Queue preserving');
    const source = { ...before.sources[0], name: 'renamed-source' };
    const next = definition('Renamed pipeline', 2, {
      sources: [source],
      processors: [{ preset: 'ecs/base-v1' }, { preset: 'batch-memory' }],
      routes: [
        { from: source.name, to: 'renamed-file' },
        { from: source.name, to: 'renamed-remote' },
      ],
      destinations: [
        file({ name: 'renamed-file' }),
        remote({ name: 'renamed-remote' }),
      ],
    });

    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 2,
            definition: next,
          }),
          1,
        ),
      )
      .expect(201)
      .expect(response => {
        expect(response.body).toMatchObject({
          pipelineId: first.body.pipelineId,
          pipelineVersion: 2,
        });
      });

    expect(await VersionHistoryModel.countDocuments({})).toBe(2);
    expect(await PipelineBundleImportModel.countDocuments({})).toBe(2);
    expect(await PipelineSecretModel.findOne({}).lean()).toMatchObject({
      version: 2,
    });
    expect(
      (await PipelineSecretModel.findOne({}).orFail())._id.toString(),
    ).toBe(secretId);
    expect(
      await PipelineModel.findById(first.body.pipelineId).lean(),
    ).toMatchObject({
      version: 2,
      name: 'Renamed pipeline',
      destinations: expect.arrayContaining([
        expect.objectContaining({
          destinationId: REMOTE_ID,
          name: 'renamed-remote',
        }),
      ]),
    });
  });

  it('allows expected-version zero creation and a queue-preserving legacy migration', async () => {
    const { agent } = await getLoggedInAgent(server);
    await trustPromotionSigner(agent, signer).expect(201);
    const first = await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 1,
            definition: definition('Legacy target'),
          }),
          0,
        ),
      )
      .expect(201);
    const pipelineId: unknown = first.body.pipelineId;
    expect(typeof pipelineId).toBe('string');
    if (typeof pipelineId !== 'string') throw new Error('Missing pipeline ID');
    await PipelineModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(pipelineId) },
      {
        $set: {
          routes: [{ from: 'kafka-in', to: 'gateway' }],
          destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
        },
      },
    );
    expect(
      await PipelineModel.collection.findOne({
        _id: new mongoose.Types.ObjectId(pipelineId),
      }),
    ).toMatchObject({
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
    });
    const legacy = parsePipelineDefinition(
      {
        ...promotionDefinition('Legacy target'),
        routes: [{ from: 'kafka-in', to: 'gateway' }],
        destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
      },
      pipelineId,
    );
    const next = definition('Legacy target', 2, {
      routes: legacy.routes,
      destinations: legacy.destinations,
    });

    await agent
      .post('/pipelines/bundles/imports')
      .send(
        importBody(
          await makePromotionBundle(signer, {
            sequence: 2,
            definition: next,
          }),
          1,
        ),
      )
      .expect(201);

    expect(await PipelineModel.findById(pipelineId).lean()).toMatchObject({
      version: 2,
      destinations: [
        expect.objectContaining({
          destinationId: legacy.destinations[0].destinationId,
          kind: 'otlp-http',
        }),
      ],
    });
    expect(await VersionHistoryModel.countDocuments({})).toBe(2);
    expect(await PipelineBundleImportModel.countDocuments({})).toBe(2);
    expect(await PipelineSecretModel.findOne({}).lean()).toMatchObject({
      version: 2,
    });
  });

  it.each(['missing', 'tombstoned', 'version conflict'])(
    'fails closed when the existing import target is %s',
    async state => {
      const { agent } = await getLoggedInAgent(server);
      await trustPromotionSigner(agent, signer).expect(201);
      const first = await agent
        .post('/pipelines/bundles/imports')
        .send(
          importBody(
            await makePromotionBundle(signer, {
              sequence: 1,
              definition: definition('Fail closed target'),
            }),
          ),
        )
        .expect(201);
      if (state === 'missing') {
        await PipelineModel.deleteOne({ _id: first.body.pipelineId });
      } else if (state === 'tombstoned') {
        await PipelineModel.updateOne(
          { _id: first.body.pipelineId },
          { $set: { tombstonedAt: new Date() } },
        );
      }
      const before = await importedState(first.body.pipelineId);

      await agent
        .post('/pipelines/bundles/imports')
        .send(
          importBody(
            await makePromotionBundle(signer, {
              sequence: 2,
              definition: definition('Fail closed target', 2),
            }),
            state === 'version conflict' ? 2 : 1,
          ),
        )
        .expect(409);

      expect(await importedState(first.body.pipelineId)).toEqual(before);
    },
  );
});
