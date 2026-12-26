import { summarizeRollout } from '@/fleet/rolloutService';
import { projectAgentUpgrade } from '@/fleet/upgradeProjection';

const now = new Date('2026-09-27T12:10:00Z');
const startedAt = new Date('2026-09-27T12:09:00Z');
const offeredAt = new Date('2026-09-27T12:09:30Z');
const imageIntent = {
  repository: 'clicksec/otel-collector',
  digest: `sha256:${'ab'.repeat(32)}`,
  expectedServiceVersion: '0.167.0',
};
const rollout = {
  id: 'cc'.repeat(12),
  selector: { role: 'edge' as const },
  fromVersion: 1,
  toVersion: 2,
  at: startedAt,
  members: [{ instanceUid: '01'.repeat(16), enrollmentId: 'ab'.repeat(12) }],
};
const appliedAgent = {
  instanceUid: '01'.repeat(16),
  enrollmentId: 'ab'.repeat(12),
  role: 'edge' as const,
  createdAt: new Date('2026-09-27T12:00:00Z'),
  configVersion: 2,
  desiredRolloutId: 'cc'.repeat(12),
  offeredRolloutId: 'cc'.repeat(12),
  offeredHash: 'aa'.repeat(32),
  offeredAt,
  lastSeen: now,
  agentDescription: {
    identifyingAttributes: [{ key: 'service.version', stringValue: '0.167.0' }],
    nonIdentifyingAttributes: [],
  },
  remoteConfigStatus: {
    status: 'APPLIED' as const,
    lastRemoteConfigHash: 'aa'.repeat(32),
  },
};

describe('rollout Collector health proof', () => {
  it.each([
    ['missing', undefined],
    ['unbound', { healthy: true, reportedAt: now }],
    [
      'previous config',
      { healthy: true, reportedAt: now, appliedConfigHash: 'bb'.repeat(32) },
    ],
    [
      'before rollout',
      {
        healthy: true,
        appliedConfigHash: appliedAgent.offeredHash,
        reportedAt: new Date('2026-09-27T12:08:59Z'),
      },
    ],
    [
      'before offer',
      {
        healthy: true,
        appliedConfigHash: appliedAgent.offeredHash,
        reportedAt: new Date('2026-09-27T12:09:29Z'),
      },
    ],
    [
      'invalid',
      {
        healthy: true,
        appliedConfigHash: appliedAgent.offeredHash,
        reportedAt: new Date(NaN),
      },
    ],
    [
      'future',
      {
        healthy: true,
        appliedConfigHash: appliedAgent.offeredHash,
        reportedAt: new Date('2026-09-27T12:11:00Z'),
      },
    ],
  ])('blocks matching APPLIED with %s health', (_name, health) => {
    const agent = { ...appliedAgent, health };
    expect(summarizeRollout([agent], rollout, now)).toMatchObject({
      aggregate: 'partial',
      counts: { applied: 0 },
    });
    expect(
      summarizeRollout([agent], rollout, now, imageIntent).aggregate,
    ).not.toBe('healthy');
    expect(
      projectAgentUpgrade(
        agent,
        {
          targeted: true,
          rolloutStartedAt: startedAt,
          toVersion: 2,
          imageIntent,
        },
        now,
      ).upgraded,
    ).toBe(false);
  });

  it('allows a fix-forward offer its own unhealthy grace before failing', () => {
    const agent = {
      ...appliedAgent,
      health: {
        healthy: false,
        reportedAt: now,
        unhealthySince: new Date('2026-09-27T12:00:00Z'),
      },
    };
    expect(summarizeRollout([agent], rollout, now).aggregate).toBe('partial');
    const later = new Date(offeredAt.getTime() + 60_001);
    expect(summarizeRollout([agent], rollout, later).aggregate).toBe('failed');
  });

  it('requires refreshed health even while agent check-ins keep advancing', () => {
    const later = new Date(now.getTime() + 6 * 60_000);
    const agent = {
      ...appliedAgent,
      lastSeen: later,
      health: {
        healthy: true,
        reportedAt: now,
        appliedConfigHash: appliedAgent.offeredHash,
      },
    };
    expect(summarizeRollout([agent], rollout, later).aggregate).toBe('partial');
  });

  it('accepts fresh healthy Collector proof after the selected offer', () => {
    const agent = {
      ...appliedAgent,
      health: {
        healthy: true,
        reportedAt: now,
        appliedConfigHash: appliedAgent.offeredHash,
      },
    };
    expect(summarizeRollout([agent], rollout, now).aggregate).toBe('healthy');
    expect(summarizeRollout([agent], rollout, now, imageIntent).aggregate).toBe(
      'healthy',
    );
  });
});
