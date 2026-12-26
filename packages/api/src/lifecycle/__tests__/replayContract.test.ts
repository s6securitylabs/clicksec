import { createHash } from 'node:crypto';

import { deriveLakeLayout } from '@/lake/layout';
import {
  parseReplayHorizon,
  parseReplayReceipt,
} from '@/lifecycle/replayContract';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 7,
};
const identity = {
  version: 'clicksec.event-id.v1',
  hash: 'a'.repeat(64),
  count: 4,
};
const destination = {
  kind: 'clickhouse',
  destinationId: '60000000-0000-4000-8000-000000000001',
  duplicatePolicy: 'exact-id-logical',
};
const archiveNamespace = deriveLakeLayout(owner).namespace;
const bufferTopic = deriveLakeLayout(owner).topic;
const exportOwnerPrefix = `tenants/${createHash('sha256')
  .update(`clicksec.export-team.v1\0${owner.teamId}`, 'utf8')
  .digest('hex')
  .slice(0, 24)}/exports`;

describe('bounded replay contract', () => {
  it('rejects the legacy raw-team namespace that does not match lake delivery', () => {
    expect(() =>
      parseReplayHorizon(
        {
          profile: 'durable-long',
          owner,
          identity,
          destination,
          source: {
            kind: 'archive',
            namespace: `team_${owner.teamId}`,
            table: 'logs_v1',
            snapshotId: '42',
            start: '2026-01-01T00:00:00.000Z',
            end: '2026-01-01T01:00:00.000Z',
            filters: [],
          },
        },
        owner.teamId,
        owner.pipelineId,
      ),
    ).toThrow();
  });

  it('rejects a short replay topic outside the authenticated owner layout', () => {
    expect(() =>
      parseReplayHorizon(
        {
          profile: 'durable-short',
          owner,
          identity,
          destination,
          source: {
            kind: 'buffer',
            topic: 'clicksec.logs.v1.attacker',
            consumerGroup: 'clicksec-replay-operation-1',
            offsetRange: {
              partition: 0,
              from: 1,
              toExclusive: 2,
              observedLogStartOffset: 1,
            },
          },
        },
        owner.teamId,
        owner.pipelineId,
      ),
    ).toThrow('Replay topic does not match the authenticated team');
  });
  it.each([
    {
      profile: 'durable-short',
      owner,
      identity,
      destination,
      source: {
        kind: 'buffer',
        topic: bufferTopic,
        consumerGroup: 'clicksec-replay-operation-1',
        offsetRange: {
          partition: 0,
          from: 10,
          toExclusive: 14,
          observedLogStartOffset: 8,
        },
      },
    },
    {
      profile: 'durable-long',
      owner,
      identity,
      destination,
      source: {
        kind: 'archive',
        namespace: archiveNamespace,
        table: 'logs_v1',
        snapshotId: '8877665544332211',
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-01-01T01:00:00.000Z',
        filters: [{ field: 'severity_number', operator: 'gte', value: 10 }],
      },
    },
    {
      profile: 'small-restore',
      owner,
      identity,
      destination,
      source: {
        kind: 'manifest',
        manifestId: '60000000-0000-4000-8000-000000000099',
        manifestHash: 'b'.repeat(64),
      },
    },
  ])('accepts a bounded $profile horizon', horizon => {
    expect(parseReplayHorizon(horizon, owner.teamId, owner.pipelineId)).toEqual(
      horizon,
    );
  });

  it.each([
    { source: { kind: 'buffer', topic: 'x' } },
    {
      source: {
        kind: 'buffer',
        topic: bufferTopic,
        consumerGroup: 'shared-production-group',
        offsetRange: {
          partition: 0,
          from: 10,
          toExclusive: 10,
          observedLogStartOffset: 8,
        },
      },
    },
    {
      source: {
        kind: 'archive',
        namespace: 'team_other',
        table: 'logs_v1',
        snapshotId: '1',
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-01-03T00:00:00.000Z',
        filters: [],
      },
    },
    {
      source: {
        kind: 'manifest',
        manifestId: '60000000-0000-4000-8000-000000000099',
        objectKeys: [
          `tenants/${owner.teamId}/pipelines/${owner.pipelineId}/exports/part.parquet`,
        ],
        manifestHash: 'b'.repeat(64),
      },
    },
    { owner: { ...owner, teamId: '64b000000000000000000009' } },
    { identity: { ...identity, version: 'replacement-id.v2' } },
  ])(
    'rejects unbounded, stale, foreign or identity-losing horizon %#',
    patch => {
      const candidate = {
        profile: 'durable-short',
        owner,
        identity,
        destination,
        source: {
          kind: 'buffer',
          topic: bufferTopic,
          consumerGroup: 'clicksec-replay-operation-1',
          offsetRange: {
            partition: 0,
            from: 10,
            toExclusive: 14,
            observedLogStartOffset: 8,
          },
        },
        ...patch,
      };
      expect(() =>
        parseReplayHorizon(candidate, owner.teamId, owner.pipelineId),
      ).toThrow();
    },
  );

  it('rejects request-carried restore object authority', () => {
    expect(() =>
      parseReplayHorizon(
        {
          profile: 'small-restore',
          owner,
          identity,
          destination,
          source: {
            kind: 'manifest',
            manifestId: '60000000-0000-4000-8000-000000000099',
            manifestHash: 'b'.repeat(64),
            objectKeys: [`${exportOwnerPrefix}/command-token/foreign.parquet`],
          },
        },
        owner.teamId,
        owner.pipelineId,
      ),
    ).toThrow();
  });

  it('binds receipts to range, destination, identity and separate counts', () => {
    expect(
      parseReplayReceipt({
        commandId: 'c'.repeat(64),
        horizonDigest: 'd'.repeat(64),
        destinationId: destination.destinationId,
        identity,
        accepted: 4,
        replayed: 4,
        restored: 0,
        rejected: 0,
        finalReconciliation: 'matched',
      }),
    ).toEqual(expect.objectContaining({ finalReconciliation: 'matched' }));
    expect(() =>
      parseReplayReceipt({
        commandId: 'c'.repeat(64),
        horizonDigest: 'd'.repeat(64),
        destinationId: destination.destinationId,
        identity,
        accepted: 4,
        replayed: 5,
        restored: 0,
        rejected: 0,
        finalReconciliation: 'matched',
      }),
    ).toThrow();
  });
});
