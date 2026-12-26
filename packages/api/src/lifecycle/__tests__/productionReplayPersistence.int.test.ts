import { closeDB, connectDB } from '@/fixtures';
import { createMongoReplayPersistence } from '@/lifecycle/productionReplayPersistence';
import type { ReplayHorizon } from '@/lifecycle/replayContract';

const horizon: ReplayHorizon = {
  profile: 'durable-short',
  owner: {
    teamId: '64b000000000000000000011',
    pipelineId: '64b000000000000000000012',
    fenceEpoch: 1,
  },
  identity: { version: 'clicksec.event-id.v1', hash: 'a'.repeat(64), count: 1 },
  destination: {
    kind: 'clickhouse',
    destinationId: '60000000-0000-4000-8000-000000000011',
    duplicatePolicy: 'exact-id-logical',
  },
  source: {
    kind: 'buffer',
    topic: 'clicksec.logs.v1.aaaaaaaaaaaaaaaaaaaaaaaa',
    consumerGroup: 'clicksec-replay-aaaaaaaaaaaaaaaa',
    offsetRange: {
      partition: 0,
      from: 0,
      toExclusive: 1,
      observedLogStartOffset: 0,
    },
  },
};

describe('durable replay receipt nonce', () => {
  beforeAll(connectDB);
  afterAll(closeDB);

  it('retains the exact nonce across a fresh persistence instance', async () => {
    const operationId = '64b000000000000000000013';
    const commandId = 'c'.repeat(64);
    const receiptNonce = '9'.repeat(64);
    const first = createMongoReplayPersistence({ horizon, operationId });
    await first.commands.persistIntent({
      commandId,
      operationId,
      horizonDigest: 'd'.repeat(64),
      chunkIndex: 0,
      parameterDigest: 'e'.repeat(64),
      receiptNonce,
    });
    const restarted = createMongoReplayPersistence({ horizon, operationId });
    await expect(restarted.commands.find(commandId)).resolves.toMatchObject({
      commandId,
      status: 'intent',
      receiptNonce,
    });
    await restarted.commands.markIssued(commandId);
    await expect(first.commands.find(commandId)).resolves.toMatchObject({
      commandId,
      status: 'issued',
      receiptNonce,
    });
  });

  it('rejects a command from another operation before writing intent', async () => {
    const persistence = createMongoReplayPersistence({
      horizon,
      operationId: '64b000000000000000000014',
    });
    await expect(
      persistence.commands.persistIntent({
        commandId: 'f'.repeat(64),
        operationId: '64b000000000000000000099',
        horizonDigest: 'd'.repeat(64),
        chunkIndex: 0,
        parameterDigest: 'e'.repeat(64),
        receiptNonce: '9'.repeat(64),
      }),
    ).rejects.toThrow('operation');
    await expect(
      persistence.commands.find('f'.repeat(64)),
    ).resolves.toBeUndefined();
  });
});
