import {
  AGENT_STALE_AFTER_MS,
  type AgentStatusInput,
  classifyAgent,
  nextAgentHealth,
  OFFER_CONVERGENCE_GRACE_MS,
  UNHEALTHY_AFTER_APPLY_GRACE_MS,
} from '@/fleet/agentStatus';

const NOW = new Date('2026-08-27T12:00:00.000Z');
const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);

const freshAgent = (
  overrides: Partial<AgentStatusInput> = {},
): AgentStatusInput => ({
  lastSeen: NOW,
  ...overrides,
});

describe('classifyAgent', () => {
  it.each([
    {
      name: 'never offered',
      agent: freshAgent(),
      expected: { drift: 'unknown', rollout: 'pending' },
    },
    {
      name: 'offered without a report',
      agent: freshAgent({ offeredHash: HASH_A, offeredAt: NOW }),
      expected: { drift: 'unknown', rollout: 'offered' },
    },
    {
      name: 'APPLYING without an echoed hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: { status: 'APPLYING' },
      }),
      expected: { drift: 'unknown', rollout: 'applying' },
    },
    {
      name: 'APPLYING with the offered hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'APPLYING',
          lastRemoteConfigHash: HASH_A,
        },
      }),
      expected: { drift: 'converging', rollout: 'applying' },
    },
    {
      name: 'APPLYING with an older hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'APPLYING',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'converging', rollout: 'applying' },
    },
    {
      name: 'APPLIED with the offered hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: HASH_A,
        },
      }),
      expected: { drift: 'in-sync', rollout: 'applied' },
    },
    {
      name: 'APPLIED without an echoed hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: { status: 'APPLIED' },
      }),
      expected: { drift: 'unknown', rollout: 'offered' },
    },
    {
      name: 'APPLIED with an older hash inside the offer grace window',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: new Date(NOW.getTime() - OFFER_CONVERGENCE_GRACE_MS),
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'converging', rollout: 'offered' },
    },
    {
      name: 'APPLIED with an older hash beyond the offer grace window',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: new Date(NOW.getTime() - OFFER_CONVERGENCE_GRACE_MS - 1),
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'drifted', rollout: 'offered' },
    },
    {
      name: 'UNSET with the offered hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'UNSET',
          lastRemoteConfigHash: HASH_A,
        },
      }),
      expected: { drift: 'converging', rollout: 'offered' },
    },
    {
      name: 'UNSET with an older hash inside the offer grace window',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'UNSET',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'converging', rollout: 'offered' },
    },
    {
      name: 'UNSET with an older hash beyond the offer grace window',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: new Date(NOW.getTime() - OFFER_CONVERGENCE_GRACE_MS - 1),
        remoteConfigStatus: {
          status: 'UNSET',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'drifted', rollout: 'offered' },
    },
    {
      name: 'mismatch without an offer timestamp',
      agent: freshAgent({
        offeredHash: HASH_A,
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'drifted', rollout: 'offered' },
    },
    {
      name: 'FAILED with the offered hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'FAILED',
          lastRemoteConfigHash: HASH_A,
        },
      }),
      expected: { drift: 'drifted', rollout: 'failed' },
    },
    {
      name: 'FAILED with a different hash',
      agent: freshAgent({
        offeredHash: HASH_A,
        offeredAt: NOW,
        remoteConfigStatus: {
          status: 'FAILED',
          lastRemoteConfigHash: HASH_B,
        },
      }),
      expected: { drift: 'drifted', rollout: 'failed' },
    },
  ])('$name', ({ agent, expected }) => {
    expect(classifyAgent(agent, NOW)).toEqual(expected);
  });

  it('treats the exact stale-clock boundary as fresh and one millisecond later as stale', () => {
    const applied = {
      offeredHash: HASH_A,
      offeredAt: NOW,
      remoteConfigStatus: {
        status: 'APPLIED' as const,
        lastRemoteConfigHash: HASH_A,
      },
    };

    expect(
      classifyAgent(
        freshAgent({
          ...applied,
          lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS),
        }),
        NOW,
      ),
    ).toEqual({ drift: 'in-sync', rollout: 'applied' });
    expect(
      classifyAgent(
        freshAgent({
          ...applied,
          lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS - 1),
        }),
        NOW,
      ),
    ).toEqual({ drift: 'unknown', rollout: 'stale' });
  });

  it('does not use effectiveConfigHash as offered/reported equality truth', () => {
    const agent = freshAgent({
      offeredHash: HASH_A,
      offeredAt: new Date(NOW.getTime() - OFFER_CONVERGENCE_GRACE_MS - 1),
      effectiveConfigHash: HASH_A,
      remoteConfigStatus: {
        status: 'APPLIED',
        lastRemoteConfigHash: HASH_B,
      },
    });

    expect(classifyAgent(agent, NOW)).toEqual({
      drift: 'drifted',
      rollout: 'offered',
    });
  });

  it('uses the same classifier only for agents selected into an active rollout', () => {
    const fleet = [
      {
        targeted: true,
        agent: freshAgent({
          offeredHash: HASH_A,
          offeredAt: NOW,
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: HASH_A,
          },
        }),
      },
      {
        targeted: true,
        agent: freshAgent({
          offeredHash: HASH_A,
          offeredAt: NOW,
          remoteConfigStatus: {
            status: 'FAILED',
            lastRemoteConfigHash: HASH_B,
          },
        }),
      },
      {
        targeted: false,
        agent: freshAgent({
          lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS - 1),
        }),
      },
    ];

    expect(
      fleet
        .filter(({ targeted }) => targeted)
        .map(({ agent }) => classifyAgent(agent, NOW).rollout),
    ).toEqual(['applied', 'failed']);
  });
});

describe('classifyAgent with the supervisor health report', () => {
  // Observed 2026-09-25 on the reference edge: a config the Collector
  // refused left only the supervisor running. It kept heartbeating and
  // echoing APPLIED for the offered hash while reporting healthy=false, and
  // the fleet showed the edge fresh, in-sync and applied while it collected
  // nothing.
  const applied = (health?: AgentStatusInput['health']) =>
    freshAgent({
      offeredHash: HASH_A,
      offeredAt: new Date(NOW.getTime() - 10 * 60 * 1000),
      remoteConfigStatus: { status: 'APPLIED', lastRemoteConfigHash: HASH_A },
      ...(health == null ? {} : { health }),
    });

  it('keeps a healthy or unreported applied agent applied', () => {
    expect(classifyAgent(applied(), NOW)).toEqual({
      drift: 'in-sync',
      rollout: 'applied',
    });
    expect(classifyAgent(applied({ healthy: true }), NOW)).toEqual({
      drift: 'in-sync',
      rollout: 'applied',
    });
  });

  it('does not flap on the brief unhealthy spell of a normal restart', () => {
    const since = new Date(NOW.getTime() - 5_000);
    expect(
      classifyAgent(applied({ healthy: false, unhealthySince: since }), NOW),
    ).toEqual({ drift: 'converging', rollout: 'applying' });
  });

  it('reports an applied config whose Collector stays unhealthy as failed', () => {
    const since = new Date(NOW.getTime() - UNHEALTHY_AFTER_APPLY_GRACE_MS - 1);
    expect(
      classifyAgent(applied({ healthy: false, unhealthySince: since }), NOW),
    ).toEqual({ drift: 'drifted', rollout: 'failed' });
  });

  it('never reads an unhealthy report of unknown duration as applied', () => {
    expect(classifyAgent(applied({ healthy: false }), NOW)).toEqual({
      drift: 'converging',
      rollout: 'applying',
    });
  });

  it('holds the exact grace boundary as still converging', () => {
    const since = new Date(NOW.getTime() - UNHEALTHY_AFTER_APPLY_GRACE_MS);
    expect(
      classifyAgent(applied({ healthy: false, unhealthySince: since }), NOW),
    ).toEqual({ drift: 'converging', rollout: 'applying' });
  });

  it('never lets a health report mask staleness', () => {
    const agent = {
      ...applied({ healthy: true }),
      lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS - 1),
    };
    expect(classifyAgent(agent, NOW)).toEqual({
      drift: 'unknown',
      rollout: 'stale',
    });
  });
});

describe('nextAgentHealth', () => {
  const T0 = new Date('2026-09-25T11:59:48.000Z');
  const T1 = new Date('2026-09-25T12:05:00.000Z');

  it('ignores a message without a boolean health report', () => {
    const previous = { healthy: true, reportedAt: T0 };
    expect(nextAgentHealth(previous, undefined, T1)).toBe(previous);
    expect(nextAgentHealth(undefined, { healthy: 'no' }, T1)).toBeUndefined();
  });

  it('starts the unhealthy clock at the first unhealthy report and keeps it', () => {
    const first = nextAgentHealth(
      { healthy: true, reportedAt: T0 },
      { healthy: false },
      T0,
    );
    expect(first).toEqual({
      healthy: false,
      unhealthySince: T0,
      reportedAt: T0,
    });
    expect(nextAgentHealth(first, { healthy: false }, T1)).toEqual({
      healthy: false,
      unhealthySince: T0,
      reportedAt: T1,
    });
  });

  it('clears the unhealthy clock on recovery', () => {
    expect(
      nextAgentHealth(
        { healthy: false, unhealthySince: T0, reportedAt: T0 },
        { healthy: true },
        T1,
      ),
    ).toEqual({ healthy: true, reportedAt: T1 });
  });
});
