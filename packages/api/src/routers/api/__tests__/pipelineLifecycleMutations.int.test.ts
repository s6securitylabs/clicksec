import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import {
  recordLifecycleConfigApplied,
  recordLifecycleConfigOffer,
} from '@/lifecycle/pipelineLifecycleCoordinator';
import { selectGuardedPipelineMutation } from '@/lifecycle/pipelineLifecycleMutationService';
import { overlayLifecycleCandidatePipelines } from '@/lifecycle/pipelineLifecycleOverlay';
import { recordLostPipelineMember } from '@/lifecycle/pipelineLostMemberService';
import { AgentModel } from '@/models/agent';
import { PipelineModel } from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import User from '@/models/user';
import { VersionHistoryModel } from '@/models/versionHistory';
import {
  encodeDeliveryReceipt,
  encodeSwitchReceipt,
  lifecycleReceiptBridge,
} from '@/opamp/services/lifecycleReceiptService';
import type { PipelineDefinition } from '@/pipelines/schema';

const destinationId = '20000000-0000-4000-8000-000000000091';
const definition = (endpoint: string) => ({
  schemaVersion: 1,
  version: 1,
  name: 'Managed gateway logs',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'remote' }],
  destinations: [
    {
      destinationId,
      name: 'remote',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint,
    },
  ],
});

describe('Phase 8 guarded pipeline lifecycle mutations', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await Promise.all([
      AgentModel.init(),
      PipelineLifecycleOperationModel.init(),
    ]);
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const registerGateway = async (
    teamId: unknown,
    gateway = 'a',
    instanceByte = '00',
  ) =>
    AgentModel.create({
      team: teamId,
      instanceUid: instanceByte.repeat(16),
      sequenceNum: 1,
      capabilities: 1,
      role: 'gateway',
      labels: {
        'gateway-id': `gateway-${gateway}`,
        'gateway-incarnation': `incarnation-${gateway}`,
      },
      componentInventory: {
        receivers: ['otlp'],
        processors: ['batch', 'transform'],
        exporters: ['otlp_http'],
        extensions: ['file_storage', 'opamp'],
        connectors: ['clicksec_lifecycle'],
        hash: 'a'.repeat(64),
        reportedAt: new Date(),
      },
      lastSeen: new Date(),
    });

  const acceptDeliveryReceipt = async (input: {
    teamId: string;
    pipelineId: string;
    operationId: string;
    commandId: string;
    gateway: string;
    revision: number;
    through: number;
  }) =>
    lifecycleReceiptBridge.accept(
      {
        teamId: input.teamId,
        gatewayId: `gateway-${input.gateway}`,
        incarnation: `incarnation-${input.gateway}`,
      },
      {
        capability: 'io.clicksec.lifecycle.v1',
        type: 'delivery-receipt',
        data: encodeDeliveryReceipt({
          version: 1,
          commandId: input.commandId,
          teamId: input.teamId,
          pipelineId: input.pipelineId,
          operationId: input.operationId,
          gatewayId: `gateway-${input.gateway}`,
          incarnation: `incarnation-${input.gateway}`,
          revision: input.revision,
          terminalThroughSequence: input.through,
          sinks: [destinationId],
          durableAt: new Date().toISOString(),
        }),
      },
    );

  it('selects one durable operation before an admitted update writes pipeline state', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await registerGateway(team._id);

    const candidate = definition('https://second.example.test:4318');
    const selected = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(candidate)
      .expect(202);
    expect(selected.body).toMatchObject({
      reason: 'pipeline-lifecycle-selected',
      operation: {
        pipelineId: created.body.id,
        kind: 'mutation',
        state: 'quiescing',
        expectedPipelineVersion: 1,
        denominator: {
          members: [{ gatewayId: 'gateway-a', incarnation: 'incarnation-a' }],
          sinks: [destinationId],
          receipts: [],
        },
      },
    });
    expect(JSON.stringify(selected.body.operation.denominator)).not.toContain(
      'lastOldSequence',
    );
    expect(selected.body.operation.commands).toHaveLength(1);
    expect(selected.body.operation.commands[0]).toMatchObject({
      kind: 'quiesce',
      status: 'intent',
    });

    const unchanged = await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200);
    expect(unchanged.body).toMatchObject({
      version: 1,
      destinations: [
        expect.objectContaining({
          endpoint: 'https://first.example.test:4318',
        }),
      ],
    });

    const repeated = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(candidate)
      .expect(202);
    expect(repeated.body.operation.id).toBe(selected.body.operation.id);
    expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(1);
  });

  it.each([
    [
      'disable',
      (
        agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'],
        id: string,
      ) =>
        agent.put(`/pipelines/${id}`).send({
          ...definition('https://first.example.test:4318'),
          enabled: false,
        }),
    ],
    [
      'delete',
      (
        agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'],
        id: string,
      ) => agent.delete(`/pipelines/${id}`).send({ expectedVersion: 1 }),
    ],
  ])(
    'selects before %s and leaves the pipeline untouched',
    async (kind, mutate) => {
      const { agent, team } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition('https://first.example.test:4318'))
        .expect(201);
      await registerGateway(team._id);

      const response = await mutate(agent, created.body.id).expect(202);
      expect(response.body).toMatchObject({
        reason: 'pipeline-lifecycle-selected',
        operation: { kind, state: 'quiescing' },
      });
      await agent
        .get(`/pipelines/${created.body.id}`)
        .expect(200)
        .expect(({ body }) =>
          expect(body).toMatchObject({ version: 1, enabled: true }),
        );
    },
  );

  // An invited operator has no legacy lifecycleOperator flag (it is fixed at
  // creation and only the first owner receives it). The team role alone must
  // grant the same guarded mutation authority the lifecycle routes grant.
  it('selects a guarded disable for an invited operator without the legacy flag', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await registerGateway(team._id);
    const email = 'invited-operator@example.test';
    const password = 'throwaway-invited-operator-password';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({
        email,
        name: 'Invited operator',
        team: team._id,
        role: 'operator',
      }),
      password,
    ]);
    expect((await User.findOne({ email }).orFail()).lifecycleOperator).toBe(
      false,
    );
    const operator = getAgent(server);
    await operator
      .post('/login/password')
      .send({ email, password })
      .expect(303);

    const response = await operator
      .put(`/pipelines/${created.body.id}`)
      .send({
        ...definition('https://first.example.test:4318'),
        enabled: false,
      })
      .expect(202);
    expect(response.body).toMatchObject({
      reason: 'pipeline-lifecycle-selected',
      operation: { kind: 'disable', state: 'quiescing' },
    });
  });

  // The service repeats the authority check behind the route policy, so a
  // caller that bypasses the routes still cannot select a mutation.
  it('refuses a guarded mutation for a member whose role lacks pipeline write', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    const before = (
      await agent.get(`/pipelines/${created.body.id}`).expect(200)
    ).body as PipelineDefinition;
    for (const role of ['analyst', 'viewer'] as const) {
      const member = await User.create({
        email: `${role}-member@example.test`,
        team: team._id,
        role,
      });
      await expect(
        selectGuardedPipelineMutation({
          teamId: team._id.toString(),
          pipelineId: created.body.id,
          kind: 'disable',
          before,
          after: { ...before, enabled: false },
          actor: { userId: member._id.toString(), email: member.email },
        }),
      ).rejects.toMatchObject({
        reason: 'lifecycle-operator-required',
        status: 403,
      });
    }
    expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(0);
  });

  it('selects the exact history rollback controller before restoring bytes', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await agent
      .put(`/pipelines/${created.body.id}`)
      .send({
        ...definition('https://first.example.test:4318'),
        name: 'Version two',
      })
      .expect(200);
    await PipelineModel.updateOne(
      { _id: created.body.id },
      {
        $set: {
          'destinations.0.endpoint': 'https://runtime.example.test:4318',
        },
      },
    );
    await registerGateway(team._id);

    const response = await agent
      .post(`/pipelines/${created.body.id}/rollbacks`)
      .send({
        expectedVersion: 2,
        targetVersion: 1,
        reason: 'Restore version one',
      })
      .expect(202);
    expect(response.body).toMatchObject({
      reason: 'pipeline-lifecycle-selected',
      operation: { kind: 'rollback', expectedPipelineVersion: 2 },
    });
    await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ version: 2, name: 'Version two' });
        expect(body.destinations[0].endpoint).toBe(
          'https://runtime.example.test:4318',
        );
      });
  });

  it('rejects a stale version before creating any lifecycle operation', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await agent
      .put(`/pipelines/${created.body.id}`)
      .send({
        ...definition('https://first.example.test:4318'),
        name: 'Version two',
      })
      .expect(200);
    await registerGateway(team._id);

    await agent
      .put(`/pipelines/${created.body.id}`)
      .send(definition('https://stale.example.test:4318'))
      .expect(409);
    expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(0);
  });

  it('permits only one active intent and makes no pipeline write', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await registerGateway(team._id);
    await agent
      .put(`/pipelines/${created.body.id}`)
      .send(definition('https://second.example.test:4318'))
      .expect(202);

    const conflict = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(definition('https://third.example.test:4318'))
      .expect(409);
    expect(conflict.body.reason).toBe('lifecycle-operation-active');
    expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(1);
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 1,
    });
  });

  it('commits the candidate only after every frozen gateway drains and applies it', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await registerGateway(team._id, 'a', '11');
    await registerGateway(team._id, 'b', '22');
    const selected = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(definition('https://second.example.test:4318'))
      .expect(202);
    const operation = selected.body.operation;
    const commandId = operation.commands[0].commandId;
    const durableAt = new Date().toISOString();
    const acceptReceipt = (gateway: string, sequence: number) =>
      lifecycleReceiptBridge.accept(
        {
          teamId: team._id.toString(),
          gatewayId: `gateway-${gateway}`,
          incarnation: `incarnation-${gateway}`,
        },
        {
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: encodeSwitchReceipt({
            version: 1,
            commandId,
            teamId: team._id.toString(),
            pipelineId: created.body.id,
            operationId: operation.id,
            gatewayId: `gateway-${gateway}`,
            incarnation: `incarnation-${gateway}`,
            fenceEpoch: operation.denominator.fenceEpoch,
            priorRevision: 1,
            lastOldSequence: sequence,
            identityHash: 'd'.repeat(64),
            durableAt,
          }),
        },
      );

    await acceptReceipt('a', 41);
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'quiescing' });
    await acceptReceipt('b', 52);
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'applying' });
    await expect(acceptReceipt('b', 52)).resolves.toMatchObject({
      gatewayId: 'gateway-b',
      lastOldSequence: 52,
    });
    await expect(
      recordLifecycleConfigApplied({
        teamId: team._id.toString(),
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: '0'.repeat(64),
      }),
    ).resolves.toBeUndefined();
    const afterStaleApplied = await PipelineLifecycleOperationModel.findById(
      operation.id,
    ).lean();
    expect(
      (afterStaleApplied?.denominator as { applyReceipts?: unknown[] })
        .applyReceipts ?? [],
    ).toEqual([]);
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 1,
      destinations: [
        expect.objectContaining({
          endpoint: 'https://first.example.test:4318',
        }),
      ],
    });

    for (const gateway of ['a', 'b']) {
      await recordLifecycleConfigOffer({
        teamId: team._id.toString(),
        gatewayId: `gateway-${gateway}`,
        incarnation: `incarnation-${gateway}`,
        configHash: gateway.repeat(64),
      });
    }
    await expect(acceptReceipt('b', 52)).resolves.toMatchObject({
      gatewayId: 'gateway-b',
      lastOldSequence: 52,
    });
    await recordLifecycleConfigApplied({
      teamId: team._id.toString(),
      gatewayId: 'gateway-a',
      incarnation: 'incarnation-a',
      configHash: 'a'.repeat(64),
    });
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'applying' });
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 1,
    });

    await recordLifecycleConfigApplied({
      teamId: team._id.toString(),
      gatewayId: 'gateway-b',
      incarnation: 'incarnation-b',
      configHash: 'b'.repeat(64),
    });
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'applying', active: true });
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 1,
    });
    await acceptDeliveryReceipt({
      teamId: team._id.toString(),
      pipelineId: created.body.id,
      operationId: operation.id,
      commandId,
      gateway: 'a',
      revision: 2,
      through: 44,
    });
    await acceptDeliveryReceipt({
      teamId: team._id.toString(),
      pipelineId: created.body.id,
      operationId: operation.id,
      commandId,
      gateway: 'b',
      revision: 2,
      through: 55,
    });
    expect(
      await PipelineLifecycleOperationModel.findById(operation.id).lean(),
    ).toMatchObject({ state: 'completed', active: false });
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 2,
      destinations: [
        expect.objectContaining({
          endpoint: 'https://second.example.test:4318',
        }),
      ],
    });
    expect(
      await VersionHistoryModel.countDocuments({ entityId: created.body.id }),
    ).toBe(2);
  });

  it.each([
    ['cancellation', 'cancelling'],
    ['expired recovery horizon', 'irrecoverable_data_loss'],
  ] as const)(
    'refuses a late apply receipt after %s',
    async (condition, expectedState) => {
      const { agent, team } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition('https://first.example.test:4318'))
        .expect(201);
      await registerGateway(team._id, 'a', '66');
      const selected = await agent
        .put(`/pipelines/${created.body.id}`)
        .send(definition('https://second.example.test:4318'))
        .expect(202);
      const operation = selected.body.operation;
      await lifecycleReceiptBridge.accept(
        {
          teamId: team._id.toString(),
          gatewayId: 'gateway-a',
          incarnation: 'incarnation-a',
        },
        {
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: encodeSwitchReceipt({
            version: 1,
            commandId: operation.commands[0].commandId,
            teamId: team._id.toString(),
            pipelineId: created.body.id,
            operationId: operation.id,
            gatewayId: 'gateway-a',
            incarnation: 'incarnation-a',
            fenceEpoch: operation.denominator.fenceEpoch,
            priorRevision: 1,
            lastOldSequence: 7,
            identityHash: 'd'.repeat(64),
            durableAt: new Date().toISOString(),
          }),
        },
      );
      await recordLifecycleConfigOffer({
        teamId: team._id.toString(),
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: 'd'.repeat(64),
      });
      if (condition === 'cancellation') {
        await agent
          .post(
            `/pipelines/${created.body.id}/lifecycle-operations/${operation.id}/cancel`,
          )
          .send({ reason: 'Stop this change before delivery resumes' })
          .expect(202);
      } else {
        await PipelineLifecycleOperationModel.updateOne(
          { _id: operation.id },
          { $set: { originalDeadline: new Date(Date.now() - 1_000) } },
        );
      }
      await recordLifecycleConfigApplied({
        teamId: team._id.toString(),
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: 'd'.repeat(64),
      });
      expect(
        await PipelineLifecycleOperationModel.findById(operation.id).lean(),
      ).toMatchObject({ state: expectedState });
      expect(
        await PipelineModel.findById(created.body.id).lean(),
      ).toMatchObject({
        version: 1,
      });
    },
  );

  it.each([
    ['disable', false],
    ['delete', true],
  ] as const)(
    'removes a pipeline from provisional delivery and atomically completes %s',
    async (kind, tombstone) => {
      const { agent, team } = await getLoggedInAgent(server);
      const initial = definition('https://first.example.test:4318');
      const created = await agent.post('/pipelines').send(initial).expect(201);
      await registerGateway(team._id, 'a', '33');

      const selected =
        kind === 'disable'
          ? await agent
              .put(`/pipelines/${created.body.id}`)
              .send({ ...initial, enabled: false })
              .expect(202)
          : await agent
              .delete(`/pipelines/${created.body.id}`)
              .send({ expectedVersion: 1 })
              .expect(202);
      const operation = selected.body.operation;
      await lifecycleReceiptBridge.accept(
        {
          teamId: team._id.toString(),
          gatewayId: 'gateway-a',
          incarnation: 'incarnation-a',
        },
        {
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: encodeSwitchReceipt({
            version: 1,
            commandId: operation.commands[0].commandId,
            teamId: team._id.toString(),
            pipelineId: created.body.id,
            operationId: operation.id,
            gatewayId: 'gateway-a',
            incarnation: 'incarnation-a',
            fenceEpoch: operation.denominator.fenceEpoch,
            priorRevision: 1,
            lastOldSequence: 9,
            identityHash: 'd'.repeat(64),
            durableAt: new Date().toISOString(),
          }),
        },
      );

      expect(
        await overlayLifecycleCandidatePipelines(
          team._id.toString(),
          'gateway',
          [{ id: created.body.id, definition: initial as PipelineDefinition }],
        ),
      ).toEqual([]);
      expect(
        await PipelineModel.findById(created.body.id).lean(),
      ).toMatchObject({
        version: 1,
        enabled: true,
      });

      await recordLifecycleConfigOffer({
        teamId: team._id.toString(),
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: 'c'.repeat(64),
      });
      await recordLifecycleConfigApplied({
        teamId: team._id.toString(),
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: 'c'.repeat(64),
      });
      await acceptDeliveryReceipt({
        teamId: team._id.toString(),
        pipelineId: created.body.id,
        operationId: operation.id,
        commandId: operation.commands[0].commandId,
        gateway: 'a',
        revision: 2,
        through: 12,
      });

      expect(
        await PipelineLifecycleOperationModel.findById(operation.id).lean(),
      ).toMatchObject({ state: 'completed', active: false });
      const stored = await PipelineModel.findById(created.body.id).lean();
      expect(stored).toMatchObject({ version: 2 });
      if (tombstone) {
        expect(stored?.tombstonedAt).toBeInstanceOf(Date);
      } else {
        expect(stored).toMatchObject({ enabled: false });
      }
      expect(
        await VersionHistoryModel.countDocuments({ entityId: created.body.id }),
      ).toBe(2);
    },
  );

  it('keeps a lost gateway in the frozen set when recovery cannot be verified', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('https://first.example.test:4318'))
      .expect(201);
    await registerGateway(team._id, 'a', '44');
    await registerGateway(team._id, 'b', '55');
    const selected = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(definition('https://second.example.test:4318'))
      .expect(202);
    const operation = selected.body.operation;

    for (const [gateway, sequence] of [
      ['a', 21],
      ['b', 34],
    ] as const) {
      await lifecycleReceiptBridge.accept(
        {
          teamId: team._id.toString(),
          gatewayId: `gateway-${gateway}`,
          incarnation: `incarnation-${gateway}`,
        },
        {
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: encodeSwitchReceipt({
            version: 1,
            commandId: operation.commands[0].commandId,
            teamId: team._id.toString(),
            pipelineId: created.body.id,
            operationId: operation.id,
            gatewayId: `gateway-${gateway}`,
            incarnation: `incarnation-${gateway}`,
            fenceEpoch: operation.denominator.fenceEpoch,
            priorRevision: 1,
            lastOldSequence: sequence,
            identityHash: 'f'.repeat(64),
            durableAt: new Date().toISOString(),
          }),
        },
      );
    }
    await recordLifecycleConfigOffer({
      teamId: team._id.toString(),
      gatewayId: 'gateway-a',
      incarnation: 'incarnation-a',
      configHash: 'e'.repeat(64),
    });
    await recordLifecycleConfigApplied({
      teamId: team._id.toString(),
      gatewayId: 'gateway-a',
      incarnation: 'incarnation-a',
      configHash: 'e'.repeat(64),
    });
    await acceptDeliveryReceipt({
      teamId: team._id.toString(),
      pipelineId: created.body.id,
      operationId: operation.id,
      commandId: operation.commands[0].commandId,
      gateway: 'a',
      revision: 2,
      through: 21,
    });

    await agent
      .post(
        `/pipelines/${created.body.id}/lifecycle-operations/${operation.id}/lost-members`,
      )
      .send({
        member: {
          gatewayId: 'gateway-b',
          incarnation: 'incarnation-b',
        },
        disposition: 'recovered_and_retired',
        reason: 'Gateway was retired after its saved delivery was recovered',
        deadline: new Date(Date.now() + 60_000).toISOString(),
        credentialFenced: true,
        source: {
          kind: 'archive',
          receiptCommandId: operation.commands[0].commandId,
          throughSequence: 34,
          identityHash: 'f'.repeat(64),
          count: 34,
        },
        sinks: [
          {
            sink: destinationId,
            accepted: 34,
            rejected: 0,
          },
        ],
      })
      .expect(400);
    const storedOperation = await PipelineLifecycleOperationModel.findById(
      operation.id,
    ).orFail();
    await expect(
      recordLostPipelineMember({
        teamId: team._id.toString(),
        pipelineId: created.body.id,
        operationId: operation.id,
        actor: {
          userId: storedOperation.actor.userId.toString(),
          email: storedOperation.actor.email,
        },
        request: {
          member: {
            gatewayId: 'gateway-b',
            incarnation: 'incarnation-b',
          },
          disposition: 'recovered_and_retired',
          reason: 'Trusted recovery adapter verified saved delivery',
          deadline: new Date(Date.now() + 60_000).toISOString(),
          credentialFenced: true,
          source: {
            kind: 'archive',
            receiptCommandId: operation.commands[0].commandId,
            throughSequence: 34,
            identityHash: 'f'.repeat(64),
            count: 34,
          },
          sinks: [{ sink: destinationId, accepted: 34, rejected: 0 }],
        },
      }),
    ).rejects.toThrow('Verified lost-member recovery is unavailable');
    const blocked = await PipelineLifecycleOperationModel.findById(
      operation.id,
    ).orFail();
    expect(blocked.toObject()).toMatchObject({
      state: 'applying',
      denominator: {
        members: expect.arrayContaining([
          { gatewayId: 'gateway-b', incarnation: 'incarnation-b' },
        ]),
        lostMembers: [],
      },
    });
    expect(await PipelineModel.findById(created.body.id).lean()).toMatchObject({
      version: 1,
    });
  });
});
