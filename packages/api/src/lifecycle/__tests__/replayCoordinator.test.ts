import { createHash } from 'node:crypto';

import { deriveLakeLayout } from '@/lake/layout';
import { parseReplayHorizon } from '@/lifecycle/replayContract';
import {
  coordinateReplayChunk,
  ReplayCoordinationError,
  type ReplayCoordinatorDependencies,
  type ReplayEvent,
} from '@/lifecycle/replayCoordinator';

const horizon = {
  profile: 'durable-short' as const,
  owner: {
    teamId: '64b000000000000000000001',
    pipelineId: '64b000000000000000000002',
    fenceEpoch: 7,
  },
  identity: {
    version: 'clicksec.event-id.v1' as const,
    hash: '8cd173ca9b192d57bdacee823f5fb2fb39bb244ca63349f1219c366803af7a0a',
    count: 2,
  },
  destination: {
    kind: 'clickhouse' as const,
    destinationId: '60000000-0000-4000-8000-000000000001',
    duplicatePolicy: 'exact-id-logical' as const,
  },
  source: {
    kind: 'buffer' as const,
    topic: deriveLakeLayout({
      teamId: '64b000000000000000000001',
      pipelineId: '64b000000000000000000002',
    }).topic,
    consumerGroup: 'clicksec-replay-operation-1',
    offsetRange: {
      partition: 0,
      from: 10,
      toExclusive: 12,
      observedLogStartOffset: 8,
    },
  },
};
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const horizonDigest = digest(
  parseReplayHorizon(horizon, horizon.owner.teamId, horizon.owner.pipelineId),
);
const commandId = digest({
  operationId: 'operation-1',
  horizonDigest,
  chunkIndex: 0,
  destinationId: horizon.destination.destinationId,
});
const events: ReplayEvent[] = [
  {
    teamId: horizon.owner.teamId,
    pipelineId: horizon.owner.pipelineId,
    eventId: '1'.repeat(64),
    eventIdVersion: 'clicksec.event-id.v1',
    bytes: 128,
  },
  {
    teamId: horizon.owner.teamId,
    pipelineId: horizon.owner.pipelineId,
    eventId: '2'.repeat(64),
    eventIdVersion: 'clicksec.event-id.v1',
    bytes: 128,
  },
];

const harness = () => {
  const calls: string[] = [];
  let command:
    | {
        commandId: string;
        receiptNonce?: string;
        status: 'intent' | 'issued' | 'ambiguous' | 'receipted';
        receipt?: Parameters<
          ReplayCoordinatorDependencies['commands']['persistReceipt']
        >[0];
      }
    | undefined;
  const dependencies: ReplayCoordinatorDependencies = {
    lock: {
      acquire: jest.fn(async () => {
        calls.push('lock');
        return 'acquired';
      }),
    },
    source: {
      read: jest.fn(async () => {
        calls.push('read');
        return events;
      }),
    },
    commands: {
      find: jest.fn(async () => command),
      persistIntent: jest.fn(async input => {
        calls.push('intent');
        command = {
          commandId: input.commandId,
          receiptNonce: input.receiptNonce,
          status: 'intent',
        };
      }),
      markIssued: jest.fn(async () => {
        calls.push('issued');
        if (command != null) command.status = 'issued';
      }),
      markAmbiguous: jest.fn(async () => {
        calls.push('ambiguous');
        if (command != null) command.status = 'ambiguous';
      }),
      persistReceipt: jest.fn(async () => {
        calls.push('receipt');
      }),
    },
    destination: {
      deliver: jest.fn(async () => {
        calls.push('deliver');
        return {
          status: 'found' as const,
          remoteIdentity: 'clickhouse:part-7',
        };
      }),
      lookup: jest.fn(async () => {
        calls.push('lookup');
        return {
          status: 'found' as const,
          remoteIdentity: 'clickhouse:part-7',
        };
      }),
      reconcile: jest.fn(async () => {
        calls.push('reconcile');
        return { status: 'matched' as const, accepted: 2, rejected: 0 };
      }),
    },
  };
  return {
    dependencies,
    calls,
    setCommand: (value: typeof command) => {
      command = value;
    },
  };
};

describe('replay coordinator', () => {
  it('persists chunk intent before destination delivery and gates completion on final reconciliation', async () => {
    const subject = harness();
    const result = await coordinateReplayChunk({
      operationId: 'operation-1',
      state: 'replaying',
      authenticatedTeamId: horizon.owner.teamId,
      horizon,
      chunkIndex: 0,
      dependencies: subject.dependencies,
    });
    expect(subject.calls).toEqual([
      'lock',
      'read',
      'intent',
      'issued',
      'deliver',
      'reconcile',
      'receipt',
    ]);
    expect(result).toMatchObject({
      state: 'complete',
      receipt: { replayed: 2, rejected: 0, finalReconciliation: 'matched' },
    });
    const persisted = jest.mocked(subject.dependencies.commands.persistIntent)
      .mock.calls[0][0];
    expect(persisted.receiptNonce).toMatch(/^[a-f0-9]{64}$/);
    expect(subject.dependencies.destination.deliver).toHaveBeenCalledWith(
      commandId,
      events,
      persisted.receiptNonce,
    );
    expect(subject.dependencies.destination.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ receiptNonce: persisted.receiptNonce }),
    );
  });

  it.each(['issued', 'ambiguous'] as const)(
    'uses destination lookup for a durable %s command after restart',
    async status => {
      const subject = harness();
      subject.setCommand({
        commandId,
        receiptNonce: '9'.repeat(64),
        status,
      });
      await coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
      });
      expect(subject.dependencies.destination.lookup).toHaveBeenCalledTimes(1);
      expect(subject.dependencies.destination.lookup).toHaveBeenCalledWith(
        commandId,
        '9'.repeat(64),
      );
      expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
    },
  );

  it('holds an older unreceipted command without a durable nonce for operator reconciliation', async () => {
    const subject = harness();
    subject.setCommand({ commandId, status: 'ambiguous' });
    await expect(
      coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
      }),
    ).rejects.toEqual(
      expect.objectContaining({ reason: 'replay-reconciliation-required' }),
    );
    expect(subject.dependencies.destination.lookup).not.toHaveBeenCalled();
    expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
  });

  it('resumes a durably receipted chunk without redelivery after an operation-state crash', async () => {
    const subject = harness();
    subject.setCommand({
      commandId,
      status: 'receipted',
      receipt: {
        commandId,
        horizonDigest,
        destinationId: horizon.destination.destinationId,
        identity: horizon.identity,
        accepted: 2,
        replayed: 2,
        restored: 0,
        rejected: 0,
        finalReconciliation: 'matched',
      },
    });
    const result = await coordinateReplayChunk({
      operationId: 'operation-1',
      state: 'replaying',
      authenticatedTeamId: horizon.owner.teamId,
      horizon,
      chunkIndex: 0,
      dependencies: subject.dependencies,
    });
    expect(result).toMatchObject({
      state: 'complete',
      receipt: { accepted: 2 },
    });
    expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
    expect(subject.dependencies.destination.lookup).not.toHaveBeenCalled();
  });

  it('records ambiguity after a lost acknowledgement and does not claim completion', async () => {
    const subject = harness();
    subject.dependencies.destination.deliver = jest.fn(async () => {
      subject.calls.push('deliver');
      throw new Error('acknowledgement lost');
    });
    await expect(
      coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
      }),
    ).resolves.toEqual({ state: 'recovering' });
    expect(subject.calls).toEqual([
      'lock',
      'read',
      'intent',
      'issued',
      'deliver',
      'ambiguous',
    ]);
    const nonce = jest.mocked(subject.dependencies.commands.persistIntent).mock
      .calls[0][0].receiptNonce;
    await coordinateReplayChunk({
      operationId: 'operation-1',
      state: 'replaying',
      authenticatedTeamId: horizon.owner.teamId,
      horizon,
      chunkIndex: 0,
      dependencies: subject.dependencies,
    });
    expect(subject.dependencies.destination.lookup).toHaveBeenCalledWith(
      commandId,
      nonce,
    );
  });

  it.each(['unknown', 'mismatch'] as const)(
    'blocks an ambiguous lookup result of %s',
    async status => {
      const subject = harness();
      subject.setCommand({
        commandId,
        receiptNonce: '9'.repeat(64),
        status: 'ambiguous',
      });
      subject.dependencies.destination.lookup = jest.fn(async () => ({
        status,
      }));
      await expect(
        coordinateReplayChunk({
          operationId: 'operation-1',
          state: 'replaying',
          authenticatedTeamId: horizon.owner.teamId,
          horizon,
          chunkIndex: 0,
          dependencies: subject.dependencies,
        }),
      ).rejects.toEqual(
        expect.objectContaining({ reason: 'replay-reconciliation-required' }),
      );
      expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['foreign owner', { authenticatedTeamId: '64b000000000000000000009' }],
    ['wrong aggregate state', { state: 'requested' }],
  ])('refuses %s before reading', async (_name, patch) => {
    const subject = harness();
    await expect(
      coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
        ...patch,
      }),
    ).rejects.toBeInstanceOf(ReplayCoordinationError);
    expect(subject.dependencies.source.read).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'coalesced'] as const)(
    'does not deliver an overlapping range when the lock reports %s',
    async outcome => {
      const subject = harness();
      subject.dependencies.lock.acquire = jest.fn(async () => outcome);
      const result = await coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
      });
      expect(result).toEqual({ state: outcome });
      expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ ...events[0], teamId: '64b000000000000000000009' }],
    [{ ...events[0], eventIdVersion: 'replacement-id.v2' }],
  ])('refuses foreign or replacement identity output', async invalid => {
    const subject = harness();
    subject.dependencies.source.read = jest.fn(async () => [invalid]);
    await expect(
      coordinateReplayChunk({
        operationId: 'operation-1',
        state: 'replaying',
        authenticatedTeamId: horizon.owner.teamId,
        horizon,
        chunkIndex: 0,
        dependencies: subject.dependencies,
      }),
    ).rejects.toEqual(
      expect.objectContaining({ reason: 'replay-identity-mismatch' }),
    );
    expect(subject.dependencies.destination.deliver).not.toHaveBeenCalled();
  });
});
