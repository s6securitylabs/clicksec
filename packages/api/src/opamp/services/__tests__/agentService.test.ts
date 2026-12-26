// --- mocks (hoisted; names must be prefixed with `mock`) ---
const mockSpanAttrs = new Map<string, unknown>();
const mockCounterAdds = new Map<string, unknown[][]>();

jest.mock('@opentelemetry/api', () => ({
  trace: {
    getActiveSpan: () => ({
      setAttribute: (key: string, value: unknown) => {
        mockSpanAttrs.set(key, value);
      },
    }),
  },
}));
jest.mock('@/utils/instrumentation', () => ({
  getCounter: (name: string) => ({
    add: (...args: unknown[]) => {
      const calls = mockCounterAdds.get(name) ?? [];
      calls.push(args);
      mockCounterAdds.set(name, calls);
    },
  }),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));
jest.mock('@/opamp/services/agentStore', () => ({
  AgentTeamMismatchError: class AgentTeamMismatchError extends Error {},
  findByInstanceUidForTeam: jest.fn(),
  upsertFromStatusReport: jest.fn(),
  findAllForTeam: jest.fn(),
}));

import mongoose from 'mongoose';

import type { Agent } from '@/opamp/models/agent';
import { agentService } from '@/opamp/services/agentService';
import * as agentStore from '@/opamp/services/agentStore';
import logger from '@/utils/logger';

const APPLICATIONS = 'hyperdx.opamp.remote_config_applications';
const STATUS_REPORTS = 'hyperdx.opamp.agent_status_reports';

// Unique instanceUid per test avoids cross-test bleed in the shared agentStore.
const uid = (name: string) => Buffer.from(`test-${name}`);
const identity = {
  teamId: '507f1f77bcf86cd799439011',
  role: 'edge' as const,
  labels: { environment: 'test' },
};
const processStatus = (message: Record<string, unknown>) =>
  agentService.processAgentStatus(message, identity);
let mockStoredAgent: Agent | undefined;

const mockFindByInstanceUidForTeam = jest.mocked(
  agentStore.findByInstanceUidForTeam,
);
const mockUpsertFromStatusReport = jest.mocked(
  agentStore.upsertFromStatusReport,
);

const resetTelemetry = () => {
  mockSpanAttrs.clear();
  mockCounterAdds.clear();
};

const reset = () => {
  resetTelemetry();
  mockStoredAgent = undefined;
  mockFindByInstanceUidForTeam.mockReset();
  mockFindByInstanceUidForTeam.mockImplementation(async () => mockStoredAgent);
  mockUpsertFromStatusReport.mockReset();
  mockUpsertFromStatusReport.mockImplementation(async agent => {
    mockStoredAgent = { ...agent, lastSeen: new Date() };
    return mockStoredAgent;
  });
};

describe('AgentService.processAgentStatus', () => {
  beforeEach(reset);

  it('marks a first-contact agent as new with no sequence gap', async () => {
    await processStatus({
      instanceUid: uid('new'),
      sequenceNum: 1,
      capabilities: 1,
    });
    expect(mockSpanAttrs.get('opamp.agent.is_new')).toBe(true);
    expect(mockSpanAttrs.get('opamp.agent.sequence_gap')).toBeUndefined();
    expect(mockCounterAdds.get(STATUS_REPORTS)).toContainEqual([
      1,
      { status: 'new' },
    ]);
  });

  it('persists the supervisor health report without its error text', async () => {
    const id = uid('health');
    await processStatus({
      instanceUid: id,
      sequenceNum: 1,
      capabilities: 1,
      health: { healthy: true },
    });
    expect(mockStoredAgent?.health).toMatchObject({ healthy: true });

    await processStatus({
      instanceUid: id,
      sequenceNum: 2,
      capabilities: 1,
      health: {
        healthy: false,
        lastError: 'cannot unmarshal the configuration: SECRET_VALUE',
      },
    });
    const since = mockStoredAgent?.health?.unhealthySince;
    expect(mockStoredAgent?.health).toMatchObject({ healthy: false });
    expect(since).toBeInstanceOf(Date);
    expect(JSON.stringify(mockStoredAgent?.health)).not.toContain(
      'SECRET_VALUE',
    );

    // A later unhealthy report keeps when the outage began; a report without
    // health leaves the persisted health unchanged.
    await processStatus({
      instanceUid: id,
      sequenceNum: 3,
      capabilities: 1,
      health: { healthy: false },
    });
    expect(mockStoredAgent?.health?.unhealthySince).toBe(since);
    await processStatus({ instanceUid: id, sequenceNum: 4, capabilities: 1 });
    expect(mockStoredAgent?.health?.unhealthySince).toBe(since);
  });

  it('binds positive health proof only to APPLIED in the same report', async () => {
    const id = uid('health-config');
    const hash = Buffer.alloc(32, 0xab);
    await processStatus({
      instanceUid: id,
      sequenceNum: 1,
      capabilities: 1,
      remoteConfigStatus: { status: 1, lastRemoteConfigHash: hash },
      health: { healthy: true },
    });
    expect(mockStoredAgent?.health).toMatchObject({
      appliedConfigHash: hash.toString('hex'),
    });
    await processStatus({
      instanceUid: id,
      sequenceNum: 2,
      capabilities: 1,
      health: { healthy: true },
    });
    expect(mockStoredAgent?.health).not.toHaveProperty('appliedConfigHash');
  });

  it('records the sequence gap between consecutive reports', async () => {
    const id = uid('gap');
    await processStatus({
      instanceUid: id,
      sequenceNum: 5,
      capabilities: 1,
    });
    resetTelemetry();
    await processStatus({
      instanceUid: id,
      sequenceNum: 8,
      capabilities: 1,
    });
    expect(mockSpanAttrs.get('opamp.agent.is_new')).toBe(false);
    expect(mockSpanAttrs.get('opamp.agent.sequence_gap')).toBe(3);
  });

  it('counts remote-config apply outcomes only on status transitions', async () => {
    const id = uid('cfg');
    // APPLYING -> APPLIED -> APPLIED(heartbeat)
    await processStatus({
      instanceUid: id,
      sequenceNum: 1,
      capabilities: 1,
      remoteConfigStatus: { status: 2 },
    });
    await processStatus({
      instanceUid: id,
      sequenceNum: 2,
      capabilities: 1,
      remoteConfigStatus: { status: 1 },
    });
    await processStatus({
      instanceUid: id,
      sequenceNum: 3,
      capabilities: 1,
      remoteConfigStatus: { status: 1 },
    });
    // The repeated APPLIED heartbeat must not add a third data point.
    expect(mockCounterAdds.get(APPLICATIONS)).toEqual([
      [1, { status: 'APPLYING' }],
      [1, { status: 'APPLIED' }],
    ]);
  });

  it('counts UNSET (enum 0) and buckets unknown values (bounded label)', async () => {
    await processStatus({
      instanceUid: uid('unset'),
      sequenceNum: 1,
      capabilities: 1,
      remoteConfigStatus: { status: 0 },
    });
    await processStatus({
      instanceUid: uid('unknown'),
      sequenceNum: 1,
      capabilities: 1,
      remoteConfigStatus: { status: 99 },
    });
    expect(mockCounterAdds.get(APPLICATIONS)).toContainEqual([
      1,
      { status: 'UNSET' },
    ]);
    expect(mockCounterAdds.get(APPLICATIONS)).toContainEqual([
      1,
      { status: 'unknown' },
    ]);
  });

  it('summarizes effective config bodies decoded as byte arrays', async () => {
    await processStatus({
      instanceUid: uid('array-config'),
      sequenceNum: 1,
      capabilities: 1,
      effectiveConfig: {
        configMap: {
          configMap: {
            'config.yaml': {
              body: [0, 127, 255],
              contentType: 'text/yaml',
            },
          },
        },
      },
    });

    expect(mockStoredAgent?.effectiveConfigSizeBytes).toBe(3);
    expect(mockStoredAgent?.effectiveConfigHash).toEqual(
      Buffer.from(
        '686046d1dbb9c22f1aaaedc849b8baede775935c50c3dfa616256702c356dd1b',
        'hex',
      ),
    );
  });

  it('logs ValidationError names and paths without agent-supplied values', async () => {
    const hostileValue = 'DISPOSABLE_HOSTILE_VALUE_MUST_NOT_BE_LOGGED';
    const validationError = new mongoose.Error.ValidationError();
    validationError.addError(
      'agentDescription.identifyingAttributes.0.stringValue',
      new mongoose.Error.ValidatorError({
        path: 'agentDescription.identifyingAttributes.0.stringValue',
        value: hostileValue,
        message: `Rejected ${hostileValue}`,
      }),
    );
    mockUpsertFromStatusReport.mockRejectedValueOnce(validationError);

    await expect(
      processStatus({
        instanceUid: uid('hostile-validation'),
        sequenceNum: 1,
        capabilities: 1,
      }),
    ).rejects.toBe(validationError);

    expect(logger.error).toHaveBeenCalledWith(
      {
        errorName: 'ValidationError',
        validationPaths: [
          'agentDescription.identifyingAttributes.0.stringValue',
        ],
      },
      'Error processing agent status',
    );
    expect(JSON.stringify(jest.mocked(logger.error).mock.calls)).not.toContain(
      hostileValue,
    );
  });
});
