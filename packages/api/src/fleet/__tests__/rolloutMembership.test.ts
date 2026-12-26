import {
  getRolloutDeliveryVersion,
  summarizeRollout,
} from '@/fleet/rolloutService';

const now = new Date('2026-09-27T12:00:00Z');
const enrolled = new Date('2026-09-26T12:00:00Z');
const hash = 'aa'.repeat(32);
const member = (instanceUid: string) => ({
  instanceUid,
  enrollmentId: instanceUid.slice(0, 24),
});
const a = '01'.repeat(16);
const b = '02'.repeat(16);
const rollout = {
  id: 'cc'.repeat(12),
  selector: { role: 'edge' as const },
  fromVersion: 1,
  toVersion: 2,
  at: now,
  members: [member(a), member(b)],
};
const agent = (instanceUid: string) => ({
  ...member(instanceUid),
  createdAt: enrolled,
  role: 'edge' as const,
  configVersion: 2,
  desiredRolloutId: rollout.id,
  offeredRolloutId: rollout.id,
  lastSeen: now,
  offeredAt: now,
  offeredHash: hash,
  remoteConfigStatus: {
    status: 'APPLIED' as const,
    lastRemoteConfigHash: hash,
  },
  health: { healthy: true, reportedAt: now, appliedConfigHash: hash },
});

describe('frozen rollout enrollment cohort', () => {
  it('cannot certify a legacy cohort without a receipt generation', () => {
    const { id: _id, ...legacy } = rollout;
    expect(summarizeRollout([agent(a), agent(b)], legacy, now)).toMatchObject({
      aggregate: 'degraded',
      blockedReason: 'generation-not-frozen',
    });
  });

  it.each(['desiredRolloutId', 'offeredRolloutId'])(
    'blocks a stale %s even with matching version and healthy hash',
    field => {
      const stale = { ...agent(a), [field]: 'dd'.repeat(12) };
      expect(summarizeRollout([stale, agent(b)], rollout, now)).toMatchObject({
        aggregate: 'partial',
        counts: { pending: 1, applied: 1 },
      });
    },
  );

  it('targets the same enrollment after its labels or role change', () => {
    const changed = { ...agent(a), role: 'gateway' as const };
    expect(getRolloutDeliveryVersion(changed, rollout, 1)).toBe(2);
    expect(summarizeRollout([changed, agent(b)], rollout, now)).toMatchObject({
      totalTargets: 2,
      aggregate: 'healthy',
      counts: { applied: 2 },
    });
  });

  it('does not add agents enrolled after the rollout starts', () => {
    expect(
      getRolloutDeliveryVersion(
        { ...agent('03'.repeat(16)), configVersion: undefined },
        rollout,
        1,
      ),
    ).toBe(1);
  });

  it.each([false, true])(
    'uses LKG for an unassigned outsider, including legacy cohorts (legacy=%s)',
    legacy => {
      const downgrade = {
        ...rollout,
        fromVersion: 9,
        toVersion: 2,
        ...(legacy ? { members: undefined } : {}),
      };
      const outsider = { ...agent('03'.repeat(16)), configVersion: undefined };
      expect(getRolloutDeliveryVersion(outsider, downgrade, 1)).toBe(1);
      expect(
        getRolloutDeliveryVersion(
          { ...outsider, configVersion: 3 },
          downgrade,
          1,
        ),
      ).toBe(3);
      expect(
        getRolloutDeliveryVersion(
          { ...outsider, configVersion: 3, desiredConfigVersion: 4 },
          downgrade,
          1,
        ),
      ).toBe(4);
    },
  );

  it('retains a deleted member as stale instead of shrinking to success', () => {
    expect(summarizeRollout([agent(a)], rollout, now)).toMatchObject({
      totalTargets: 2,
      aggregate: 'degraded',
      counts: { applied: 1, stale: 1 },
      agents: [
        expect.anything(),
        { instanceUid: b, status: 'stale', reason: 'member-missing' },
      ],
    });
  });

  it('refuses a replacement enrollment with the same UID', () => {
    const replacement = {
      ...agent(b),
      enrollmentId: 'ff'.repeat(12),
      configVersion: 1,
    };
    expect(getRolloutDeliveryVersion(replacement, rollout, 1)).toBe(1);
    expect(
      summarizeRollout([agent(a), replacement], rollout, now),
    ).toMatchObject({
      totalTargets: 2,
      aggregate: 'degraded',
      counts: { applied: 1, stale: 1 },
    });
  });

  it('cannot certify legacy rollouts whose original cohort is unknown', () => {
    const { members: _members, ...legacy } = rollout;
    expect(getRolloutDeliveryVersion(agent(a), legacy, 1)).toBe(2);
    expect(summarizeRollout([agent(a)], legacy, now)).toMatchObject({
      aggregate: 'degraded',
      blockedReason: 'membership-not-frozen',
    });
  });
});
