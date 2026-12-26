import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import User from '@/models/user';
import {
  decodeFailureInventoryRequest,
  encodeFailureInventoryResponse,
} from '@/opamp/services/failureInventoryProtocol';
import { lifecycleReceiptBridge } from '@/opamp/services/lifecycleReceiptService';
import {
  decodeRedriveInstruction,
  encodeRedriveReceipt,
} from '@/opamp/services/redriveProtocol';
import { encodeRedriveRefusal } from '@/opamp/services/redriveRefusalProtocol';

const definition = {
  schemaVersion: 1,
  version: 1,
  name: 'Repairable pipeline',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'clickhouse' }],
  destinations: [
    {
      destinationId: '60000000-0000-4000-8000-000000000001',
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
};

const request = {
  idempotencyKey: 'repair-command-0001',
  gatewayId: 'gateway-a',
  incarnation: 'incarnation-a',
  sequence: 7,
  eventId: 'a'.repeat(64),
  sink: 'clickhouse',
  expectedAttempts: 2,
  reason: 'ClickHouse endpoint is healthy again',
};

describe('pipeline destination repair API', () => {
  const server = getServer();
  beforeAll(async () => server.start());
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('persists exact operator intent, sends it over OpAMP and reconciles a lost receipt', async () => {
    const { agent, team, user } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition)
      .expect(201);
    await AgentModel.create({
      team: team._id,
      instanceUid: '01'.repeat(16),
      sequenceNum: 1,
      capabilities: 1,
      role: 'gateway',
      labels: {
        'gateway-id': 'gateway-a',
        'gateway-incarnation': 'incarnation-a',
      },
      lastSeen: new Date(),
    });
    const url = `/pipelines/${pipeline.body.id}/delivery-repairs`;
    const inventoryUrl = `/pipelines/${pipeline.body.id}/delivery-failures`;
    const inventory = await agent
      .post(inventoryUrl)
      .send({
        idempotencyKey: 'failure-inventory-0001',
        gatewayId: request.gatewayId,
        incarnation: request.incarnation,
        afterSequence: 0,
        afterSink: '',
        limit: 25,
      })
      .expect(201);
    const identity = {
      teamId: team._id.toString(),
      gatewayId: request.gatewayId,
      incarnation: request.incarnation,
    };
    const inventoryMessage = await lifecycleReceiptBridge.next(identity);
    expect(inventoryMessage?.type).toBe('failure-inventory-request');
    const inventoryRequest = decodeFailureInventoryRequest(
      inventoryMessage!.data,
    );
    expect(inventoryRequest.requestId).toBe(inventory.body.requestId);
    const inventoryResponse = {
      requestId: inventory.body.requestId,
      teamId: identity.teamId,
      pipelineId: pipeline.body.id,
      gatewayId: identity.gatewayId,
      incarnation: identity.incarnation,
      throughSequence: 7,
      capturedAtUnixNano: '1780000000000000000',
      entries: [
        {
          sequence: 7,
          eventId: request.eventId,
          sink: request.sink,
          reason: 'permanent_destination',
          attempts: 2,
          firstFailedUnixNano: '1780000000000000000',
          lastFailedUnixNano: '1780000000000000001',
          retryAfterUnixNano: '1780000060000000000',
        },
      ],
    };
    const inventoryEnvelope = {
      capability: 'io.clicksec.lifecycle.v1',
      type: 'failure-inventory-response',
      data: encodeFailureInventoryResponse(inventoryResponse),
    };
    await lifecycleReceiptBridge.accept(identity, inventoryEnvelope);
    await lifecycleReceiptBridge.accept(identity, inventoryEnvelope);
    await expect(
      lifecycleReceiptBridge.accept(identity, {
        ...inventoryEnvelope,
        data: encodeFailureInventoryResponse({
          ...inventoryResponse,
          entries: [],
        }),
      }),
    ).rejects.toThrow('conflicts');
    await lifecycleReceiptBridge.accept(identity, {
      ...inventoryEnvelope,
      data: encodeFailureInventoryResponse({
        ...inventoryResponse,
        capturedAtUnixNano: '1780000000000000004',
        entries: [],
      }),
    });
    await expect(
      lifecycleReceiptBridge.accept(
        { ...identity, gatewayId: 'gateway-b' },
        inventoryEnvelope,
      ),
    ).rejects.toThrow('transport owner');
    const inventoryRead = await agent
      .get(`${inventoryUrl}/${inventory.body.requestId}`)
      .expect(200);
    expect(inventoryRead.body).toMatchObject({
      status: 'completed',
      entries: [{ sequence: 7, eventId: request.eventId }],
    });
    const created = await agent.post(url).send(request).expect(201);
    expect(created.body).toMatchObject({
      status: 'intent',
      ...request,
      actorUserId: user._id.toString(),
    });
    const repeated = await agent.post(url).send(request).expect(200);
    expect(repeated.body.commandId).toBe(created.body.commandId);
    await agent
      .post(url)
      .send({ ...request, reason: 'Different repair' })
      .expect(409);

    const outbound = await lifecycleReceiptBridge.next(identity);
    expect(outbound?.type).toBe('redrive-instruction');
    const command = decodeRedriveInstruction(outbound!.data);
    expect(command).toMatchObject({
      commandId: created.body.commandId,
      pipelineId: pipeline.body.id,
      actorUserId: user._id.toString(),
      sequence: 7,
    });
    const cancelled = await agent
      .post(`${url}/${created.body.commandId}/cancel`)
      .send({ reason: 'Pause while verifying downstream health' })
      .expect(200);
    expect(cancelled.body).toMatchObject({
      status: 'cancelled',
      cancelActorUserId: user._id.toString(),
    });
    expect(await lifecycleReceiptBridge.next(identity)).toBeUndefined();
    const stale = await agent
      .post(url)
      .send({ ...request, idempotencyKey: 'repair-command-0002' })
      .expect(201);
    const staleMessage = await lifecycleReceiptBridge.next(identity);
    expect(staleMessage?.type).toBe('redrive-instruction');
    const staleCommand = decodeRedriveInstruction(staleMessage!.data);
    const refusal = {
      ...staleCommand,
      code: 'failure_changed' as const,
      observedAtUnixNano: '1780000000000000002',
    };
    await lifecycleReceiptBridge.accept(identity, {
      capability: 'io.clicksec.lifecycle.v1',
      type: 'redrive-refusal',
      data: encodeRedriveRefusal(refusal),
    });
    await lifecycleReceiptBridge.accept(identity, {
      capability: 'io.clicksec.lifecycle.v1',
      type: 'redrive-refusal',
      data: encodeRedriveRefusal({
        ...refusal,
        observedAtUnixNano: '1780000000000000003',
      }),
    });
    await expect(
      lifecycleReceiptBridge.accept(identity, {
        capability: 'io.clicksec.lifecycle.v1',
        type: 'redrive-refusal',
        data: encodeRedriveRefusal({ ...refusal, code: 'no_failure' }),
      }),
    ).rejects.toThrow('conflicts');
    const rejected = await agent
      .get(`${url}/${stale.body.commandId}`)
      .expect(200);
    expect(rejected.body).toMatchObject({
      status: 'rejected',
      refusalCode: 'failure_changed',
    });
    expect(await lifecycleReceiptBridge.next(identity)).toBeUndefined();
    const receipt = {
      ...command,
      priorRetryAfterUnixNano: '1780000000000000000',
      durableAtUnixNano: '1780000000000000001',
    };
    await lifecycleReceiptBridge.accept(identity, {
      capability: 'io.clicksec.lifecycle.v1',
      type: 'redrive-receipt',
      data: encodeRedriveReceipt(receipt),
    });
    await lifecycleReceiptBridge.accept(identity, {
      capability: 'io.clicksec.lifecycle.v1',
      type: 'redrive-receipt',
      data: encodeRedriveReceipt(receipt),
    });
    const read = await agent
      .get(`${url}/${created.body.commandId}`)
      .expect(200);
    expect(read.body).toMatchObject({
      status: 'receipted',
      priorRetryAfterUnixNano: receipt.priorRetryAfterUnixNano,
    });
    expect(await lifecycleReceiptBridge.next(identity)).toBeUndefined();
  });

  it('requires operator authority and exact team gateway ownership', async () => {
    const owner = await getLoggedInAgent(server);
    const pipeline = await owner.agent
      .post('/pipelines')
      .send(definition)
      .expect(201);
    const url = `/pipelines/${pipeline.body.id}/delivery-repairs`;
    await owner.agent.post(url).send(request).expect(404);
    await AgentModel.create({
      team: owner.team._id,
      instanceUid: '02'.repeat(16),
      sequenceNum: 1,
      capabilities: 1,
      role: 'gateway',
      labels: {
        'gateway-id': request.gatewayId,
        'gateway-incarnation': request.incarnation,
      },
      lastSeen: new Date(),
    });
    await owner.agent.post(url).send(request).expect(409);
    const email = 'ordinary-repair@example.test';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({ email, name: 'Ordinary repair user', team: owner.team._id }),
      'throwaway-repair-password',
    ]);
    const ordinary = getAgent(server);
    await ordinary
      .post('/login/password')
      .send({ email, password: 'throwaway-repair-password' })
      .expect(303);
    await ordinary.post(url).send(request).expect(403);
  });
});
