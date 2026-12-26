import { AGENT_STALE_AFTER_MS } from '@/fleet/agentStatus';
import { projectAgentUpgrade } from '@/fleet/upgradeProjection';

const NOW = new Date('2026-08-28T12:05:00.000Z');
const ROLLOUT_AT = new Date('2026-08-28T12:00:00.000Z');
const HASH_NEW = 'aa'.repeat(32);
const HASH_OLD = 'bb'.repeat(32);

const imageIntent = {
  repository: 'clicksec/otel-collector',
  digest: `sha256:${'ab'.repeat(32)}`,
  expectedServiceVersion: '0.167.0',
};

const upgradeAgent = (overrides: Record<string, unknown> = {}) => ({
  instanceUid: '01'.repeat(16),
  createdAt: new Date('2026-08-28T11:00:00.000Z'),
  lastSeen: new Date('2026-08-28T12:01:00.000Z'),
  health: { healthy: true, reportedAt: NOW, appliedConfigHash: HASH_NEW },
  agentDescription: {
    identifyingAttributes: [{ key: 'service.version', stringValue: '0.167.0' }],
    nonIdentifyingAttributes: [],
  },
  configVersion: 2,
  offeredHash: HASH_NEW,
  offeredAt: new Date('2026-08-28T12:01:00.000Z'),
  remoteConfigStatus: {
    status: 'APPLIED' as const,
    lastRemoteConfigHash: HASH_NEW,
  },
  ...overrides,
});

const project = (overrides: Record<string, unknown> = {}, targeted = true) =>
  projectAgentUpgrade(
    upgradeAgent(overrides),
    {
      targeted,
      rolloutStartedAt: ROLLOUT_AT,
      toVersion: 2,
      imageIntent,
    },
    NOW,
  );

describe('derived image upgrade truth', () => {
  it('marks upgraded only after the same instance re-enrolls with expected version and reapplied config', () => {
    expect(project()).toEqual({
      state: 'upgraded',
      upgraded: true,
      identity: {
        instanceUid: '01'.repeat(16),
        sameInstance: true,
        reEnrolled: true,
      },
      version: {
        expected: '0.167.0',
        reported: '0.167.0',
        state: 'expected',
      },
      config: {
        expectedVersion: 2,
        reportedVersion: 2,
        state: 'applied',
      },
      rollout: { drift: 'in-sync', rollout: 'applied' },
    });
  });

  it.each([
    {
      name: 'APPLIED config with the old service version',
      overrides: {
        agentDescription: {
          identifyingAttributes: [
            { key: 'service.version', stringValue: '0.154.0' },
          ],
          nonIdentifyingAttributes: [],
        },
      },
      state: 'wrong-version',
      configState: 'applied',
    },
    {
      name: 'new service version with old config evidence',
      overrides: {
        configVersion: 1,
        offeredHash: HASH_OLD,
        offeredAt: new Date('2026-08-28T11:30:00.000Z'),
        health: {
          healthy: true,
          reportedAt: NOW,
          appliedConfigHash: HASH_OLD,
        },
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: HASH_OLD,
        },
      },
      state: 'config-pending',
      configState: 'pending',
    },
    {
      name: 'missing service version',
      overrides: {
        agentDescription: {
          identifyingAttributes: [],
          nonIdentifyingAttributes: [],
        },
      },
      state: 'version-unreported',
      configState: 'applied',
    },
    {
      name: 'stale agent with otherwise complete evidence',
      overrides: {
        lastSeen: new Date(NOW.getTime() - AGENT_STALE_AFTER_MS - 1),
      },
      state: 'stale',
      configState: 'stale',
    },
  ])('never upgrades: $name', ({ overrides, state, configState }) => {
    expect(project(overrides)).toMatchObject({
      state,
      upgraded: false,
      config: { state: configState },
    });
  });

  it('distinguishes awaiting restart from same-instance re-enrollment', () => {
    expect(
      project({ lastSeen: new Date('2026-08-28T12:00:00.000Z') }),
    ).toMatchObject({
      state: 'awaiting-restart',
      identity: { sameInstance: true, reEnrolled: false },
    });
  });

  it('rejects a newly substituted instance even with matching version and config', () => {
    expect(
      project({ createdAt: new Date('2026-08-28T12:00:01.000Z') }),
    ).toMatchObject({
      state: 'unexpected-instance',
      upgraded: false,
      identity: { sameInstance: false, reEnrolled: false },
    });
  });

  it.each([
    ['pending', { configVersion: 1 }],
    [
      'applying',
      {
        remoteConfigStatus: {
          status: 'APPLYING',
          lastRemoteConfigHash: HASH_OLD,
        },
      },
    ],
    [
      'failed',
      {
        remoteConfigStatus: {
          status: 'FAILED',
          lastRemoteConfigHash: HASH_OLD,
        },
      },
    ],
  ])('preserves the shared classifier config state: %s', (state, overrides) => {
    expect(project(overrides)).toMatchObject({
      upgraded: false,
      config: { state },
    });
  });

  it('cannot upgrade an agent outside the exact rollout target set', () => {
    expect(project({}, false)).toMatchObject({
      state: 'not-targeted',
      upgraded: false,
    });
  });
});
