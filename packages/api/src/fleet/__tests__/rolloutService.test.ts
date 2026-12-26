import mongoose from 'mongoose';

import { AGENT_STALE_AFTER_MS } from '@/fleet/agentStatus';
import {
  FleetConfigValidationError,
  parseFleetConfig,
} from '@/fleet/fleetConfigSchema';
import {
  getRolloutDeliveryVersion,
  matchesRolloutSelector,
  summarizeRollout,
} from '@/fleet/rolloutService';

const NOW = new Date('2026-08-28T12:00:00.000Z');
const ACTOR_ID = new mongoose.Types.ObjectId().toString();
const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const IMAGE_INTENT = {
  repository: 'clicksec/otel-collector',
  digest: `sha256:${'ab'.repeat(32)}`,
  expectedServiceVersion: '0.167.0',
};

const activeRollout = {
  id: 'cc'.repeat(12),
  selector: { role: 'edge' as const, labels: { environment: 'production' } },
  fromVersion: 1,
  toVersion: 2,
  createdBy: ACTOR_ID,
  at: NOW,
};

const rolloutAgent = (
  instanceUid: string,
  overrides: Record<string, unknown> = {},
) => ({
  instanceUid,
  enrollmentId: instanceUid,
  role: 'edge' as const,
  labels: new Map([['environment', 'production']]),
  sequenceNum: 1,
  capabilities: 1,
  createdAt: new Date('2026-08-28T11:00:00.000Z'),
  configVersion: 2,
  desiredRolloutId: 'cc'.repeat(12),
  offeredRolloutId: 'cc'.repeat(12),
  lastSeen: NOW,
  health: { healthy: true, reportedAt: NOW, appliedConfigHash: HASH_A },
  ...overrides,
});

describe('rollout selector and delivery contracts', () => {
  it.each([
    {},
    { labels: {} },
    {
      labels: Object.fromEntries(
        Array.from({ length: 17 }, (_, index) => [`key-${index}`, 'value']),
      ),
    },
    { labels: { ['x'.repeat(129)]: 'value' } },
    { labels: { environment: 'x'.repeat(513) } },
  ])('rejects an empty or unbounded selector: %j', selector => {
    expect(() =>
      parseFleetConfig({
        team: new mongoose.Types.ObjectId().toString(),
        schemaVersion: 1,
        version: 2,
        content: {},
        lastKnownGoodVersion: 1,
        activeRollout: { ...activeRollout, selector },
      }),
    ).toThrow(FleetConfigValidationError);
  });

  it('requires exact equality for every supplied persisted role and label term', () => {
    const selector = {
      role: 'edge' as const,
      labels: { environment: 'production', region: 'us-east-1' },
    };

    expect(
      matchesRolloutSelector(
        rolloutAgent('target', {
          labels: new Map([
            ['environment', 'production'],
            ['region', 'us-east-1'],
            ['extra', 'allowed'],
          ]),
        }),
        selector,
      ),
    ).toBe(true);
    expect(
      matchesRolloutSelector(
        rolloutAgent('wrong-role', {
          role: 'gateway',
          labels: { environment: 'production', region: 'us-east-1' },
        }),
        selector,
      ),
    ).toBe(false);
    expect(
      matchesRolloutSelector(
        rolloutAgent('wrong-case', {
          labels: { environment: 'Production', region: 'us-east-1' },
        }),
        selector,
      ),
    ).toBe(false);
    expect(
      matchesRolloutSelector(
        rolloutAgent('missing-label', {
          labels: { environment: 'production' },
        }),
        selector,
      ),
    ).toBe(false);
  });

  it('delivers the selected historical version only to exact targets', () => {
    expect(
      getRolloutDeliveryVersion(
        rolloutAgent('target'),
        {
          ...activeRollout,
          members: [{ instanceUid: 'target', enrollmentId: 'target' }],
        },
        1,
      ),
    ).toBe(2);
    expect(
      getRolloutDeliveryVersion(
        rolloutAgent('non-target', { role: 'gateway', configVersion: 1 }),
        {
          ...activeRollout,
          members: [{ instanceUid: 'target', enrollmentId: 'target' }],
        },
        1,
      ),
    ).toBe(1);
    expect(
      getRolloutDeliveryVersion(
        rolloutAgent('non-target', { role: 'gateway', configVersion: 3 }),
        {
          ...activeRollout,
          members: [{ instanceUid: 'target', enrollmentId: 'target' }],
        },
        1,
      ),
    ).toBe(3);
    expect(
      getRolloutDeliveryVersion(
        {
          ...rolloutAgent('non-target', { configVersion: 3 }),
          desiredConfigVersion: 4,
        },
        {
          ...activeRollout,
          members: [{ instanceUid: 'target', enrollmentId: 'target' }],
        },
        1,
      ),
    ).toBe(4);
  });
});

describe('derived rollout truth', () => {
  const agents = [
    rolloutAgent('pending', { configVersion: 1 }),
    rolloutAgent('offered', {
      offeredHash: HASH_A,
      offeredAt: NOW,
    }),
    rolloutAgent('applying', {
      offeredHash: HASH_A,
      offeredAt: NOW,
      remoteConfigStatus: {
        status: 'APPLYING',
        lastRemoteConfigHash: HASH_B,
      },
    }),
    rolloutAgent('applied', {
      offeredHash: HASH_A,
      offeredAt: NOW,
      remoteConfigStatus: {
        status: 'APPLIED',
        lastRemoteConfigHash: HASH_A,
      },
    }),
    rolloutAgent('failed', {
      offeredHash: HASH_A,
      offeredAt: NOW,
      remoteConfigStatus: {
        status: 'FAILED',
        lastRemoteConfigHash: HASH_B,
      },
    }),
    rolloutAgent('stale', {
      offeredHash: HASH_A,
      offeredAt: NOW,
      lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS - 1),
      remoteConfigStatus: {
        status: 'APPLIED',
        lastRemoteConfigHash: HASH_A,
      },
    }),
    rolloutAgent('non-target', {
      role: 'gateway',
      offeredHash: HASH_A,
      offeredAt: NOW,
      remoteConfigStatus: {
        status: 'FAILED',
        lastRemoteConfigHash: HASH_B,
      },
    }),
  ];

  it('derives each pull-model transition through the shared classifier', () => {
    expect(
      summarizeRollout(
        agents,
        {
          ...activeRollout,
          members: agents
            .filter(agent => agent.role === 'edge')
            .map(({ instanceUid, enrollmentId }) => ({
              instanceUid,
              enrollmentId,
            })),
        },
        NOW,
      ).agents.map(agent => [agent.instanceUid, agent.status]),
    ).toEqual([
      ['pending', 'pending'],
      ['offered', 'offered'],
      ['applying', 'applying'],
      ['applied', 'applied'],
      ['failed', 'failed'],
      ['stale', 'stale'],
    ]);
  });

  it.each([
    {
      name: 'partial when any target is pending',
      agents: [agents[0], agents[3]],
      aggregate: 'partial',
    },
    {
      name: 'degraded when any target is stale',
      agents: [agents[3], agents[5]],
      aggregate: 'degraded',
    },
    {
      name: 'failed when any target reports failure',
      agents: [agents[3], agents[4]],
      aggregate: 'failed',
    },
    {
      name: 'healthy only when every target is applied',
      agents: [
        agents[3],
        rolloutAgent('applied-two', {
          ...agents[3],
          instanceUid: 'applied-two',
          enrollmentId: 'applied-two',
        }),
      ],
      aggregate: 'healthy',
    },
  ])('$name', ({ agents: selectedAgents, aggregate }) => {
    expect(
      summarizeRollout(
        selectedAgents,
        {
          ...activeRollout,
          members: selectedAgents.map(({ instanceUid, enrollmentId }) => ({
            instanceUid,
            enrollmentId,
          })),
        },
        NOW,
      ).aggregate,
    ).toBe(aggregate);
  });

  it('keeps an image rollout partial until version, identity, and config proof are all true', () => {
    const imageRollout = {
      ...activeRollout,
      members: [{ instanceUid: 'image-target', enrollmentId: 'image-target' }],
      at: new Date('2026-08-28T11:59:00.000Z'),
    };
    const configOnlyApplied = rolloutAgent('image-target', {
      createdAt: new Date('2026-08-28T11:00:00.000Z'),
      lastSeen: new Date('2026-08-28T12:01:00.000Z'),
      offeredHash: HASH_A,
      offeredAt: new Date('2026-08-28T12:00:00.000Z'),
      agentDescription: {
        identifyingAttributes: [
          { key: 'service.version', stringValue: '0.154.0' },
        ],
        nonIdentifyingAttributes: [],
      },
      remoteConfigStatus: {
        status: 'APPLIED',
        lastRemoteConfigHash: HASH_A,
      },
    });

    const partial = summarizeRollout(
      [configOnlyApplied],
      imageRollout,
      NOW,
      IMAGE_INTENT,
    );
    expect(partial).toMatchObject({
      aggregate: 'degraded',
      counts: { applied: 1 },
      agents: [
        {
          instanceUid: 'image-target',
          lastSeen: new Date('2026-08-28T12:01:00.000Z'),
          status: 'applied',
          upgrade: { state: 'wrong-version', upgraded: false },
        },
      ],
    });

    const upgraded = summarizeRollout(
      [
        {
          ...configOnlyApplied,
          agentDescription: {
            identifyingAttributes: [
              { key: 'service.version', stringValue: '0.167.0' },
            ],
            nonIdentifyingAttributes: [],
          },
        },
      ],
      imageRollout,
      NOW,
      IMAGE_INTENT,
    );
    expect(upgraded).toMatchObject({
      aggregate: 'healthy',
      agents: [{ upgrade: { state: 'upgraded', upgraded: true } }],
    });
  });
});
