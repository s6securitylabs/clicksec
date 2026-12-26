import {
  decodeSwitchInstruction,
  encodeSwitchReceipt,
  LifecycleReceiptService,
} from '@/opamp/services/lifecycleReceiptService';

const denominator = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  operationId: '64b000000000000000000003',
  prior: { revision: 4, digest: 'a'.repeat(64) },
  candidate: { revision: 5, digest: 'b'.repeat(64) },
  members: [{ gatewayId: 'gateway-a', incarnation: 'incarnation-a' }],
  sinks: ['clickhouse-main'],
  archiveProfile: 'durable' as const,
  fenceEpoch: 7,
  frozenAt: '2026-09-04T01:00:00.000Z',
  retention: {
    effectiveMs: 86_400_000,
    safetyMarginMs: 3_600_000,
    earliestRequiredAt: '2026-09-04T00:00:00.000Z',
  },
};

const message = {
  capability: 'io.clicksec.lifecycle.v1',
  type: 'switch-receipt',
  receipt: {
    version: 1,
    commandId: 'c'.repeat(64),
    teamId: denominator.teamId,
    pipelineId: denominator.pipelineId,
    operationId: denominator.operationId,
    gatewayId: 'gateway-a',
    incarnation: 'incarnation-a',
    fenceEpoch: 7,
    priorRevision: 4,
    lastOldSequence: 12,
    identityHash: 'd'.repeat(64),
    durableAt: '2026-09-04T01:00:01.000Z',
  },
};

describe('lifecycle receipt service', () => {
  it('persists one exact receipt and returns it for lost-ack lookup', async () => {
    const service = new LifecycleReceiptService();
    await expect(service.accept(message, denominator)).resolves.toEqual(
      message.receipt,
    );
    await expect(
      service.lookup({
        teamId: denominator.teamId,
        operationId: denominator.operationId,
        commandId: message.receipt.commandId,
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        fenceEpoch: 7,
      }),
    ).resolves.toEqual(message.receipt);
    await expect(service.accept(message, denominator)).resolves.toEqual(
      message.receipt,
    );
  });

  it.each([
    { capability: 'vendor.lifecycle.v2' },
    { type: 'unknown' },
    { receipt: { ...message.receipt, teamId: '64b000000000000000000009' } },
    { receipt: { ...message.receipt, incarnation: 'incarnation-new' } },
    { receipt: { ...message.receipt, fenceEpoch: 8 } },
    { receipt: { ...message.receipt, lastOldSequence: -1 } },
  ])(
    'fails closed for unsupported, foreign or stale messages %#',
    async patch => {
      const service = new LifecycleReceiptService();
      await expect(
        service.accept({ ...message, ...patch }, denominator),
      ).rejects.toThrow();
    },
  );

  it('rejects a conflicting receipt for the same durable command', async () => {
    const service = new LifecycleReceiptService();
    await service.accept(message, denominator);
    await expect(
      service.accept(
        {
          ...message,
          receipt: { ...message.receipt, lastOldSequence: 13 },
        },
        denominator,
      ),
    ).rejects.toThrow('conflicts');
  });

  it('uses the versioned binary payload inside the standard custom envelope', async () => {
    const service = new LifecycleReceiptService();
    const instruction = {
      commandId: message.receipt.commandId,
      teamId: denominator.teamId,
      pipelineId: denominator.pipelineId,
      operationId: denominator.operationId,
      gatewayId: 'gateway-a',
      incarnation: 'incarnation-a',
      fenceEpoch: 7,
      priorRevision: 4,
    };
    const outbound = service.instruction(instruction);
    expect(outbound).toMatchObject({
      capability: 'io.clicksec.lifecycle.v1',
      type: 'switch-instruction',
    });
    expect(Buffer.isBuffer(outbound.data)).toBe(true);
    expect(decodeSwitchInstruction(outbound.data)).toEqual(instruction);

    await expect(
      service.accept(
        {
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: encodeSwitchReceipt(message.receipt),
        },
        denominator,
      ),
    ).resolves.toEqual(message.receipt);
  });
});
