import { serializeLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

jest.retryTimes(0);
const selected = {
  profile: 'native-snapshot',
  destinationId: '60000000-0000-4000-8000-000000000001',
  table: 'logs_otlp_v1',
  resourceProfile: 'bounded-v1',
};
function operation(horizon: Record<string, unknown>) {
  const at = new Date('2026-10-07T02:00:00Z');
  return new PipelineLifecycleOperationModel({
    team: '64b000000000000000000001',
    pipeline: '64b000000000000000000002',
    actor: { userId: '64b000000000000000000003', email: 'owner@example.test' },
    reason: 'Export reviewed native originals',
    kind: 'export',
    target: { kind: 'export', digest: 'a'.repeat(64) },
    expectedPipelineVersion: 1,
    idempotencyKey: 'reviewed-native-export',
    intentDigest: 'b'.repeat(64),
    state: 'requested',
    stateVersion: 1,
    active: true,
    originalDeadline: new Date(at.getTime() + 60000),
    denominator: {},
    horizon,
    history: [],
    createdAt: at,
    updatedAt: at,
  });
}

it('shows a stored native export without its private storage details', () => {
  const serialized = serializeLifecycleOperation(
    operation({
      ...selected,
      publication: {
        providerId: 'private-provider',
        configurationHash: 'c'.repeat(64),
        tables: [{ uuid: 'private-physical-table' }],
      },
      nativeSnapshot: {
        prepare: {
          metadataLocation: 'https://private-catalog.invalid/original.json',
        },
        credentials: { token: 'private-reader-token' },
      },
    }),
  );
  expect(serialized.horizon).toEqual(selected);
  const publicJson = JSON.stringify(serialized);
  for (const privateValue of [
    'private-provider',
    'private-physical-table',
    'private-catalog.invalid',
    'private-reader-token',
    'c'.repeat(64),
  ])
    expect(publicJson).not.toContain(privateValue);
});

it('preserves the existing bounded small-archive horizon', () => {
  const horizon = {
    profile: 'small-export',
    signal: 'logs',
    table: 'otel_logs',
    start: '2026-10-07T01:00:00Z',
    end: '2026-10-07T01:01:00Z',
  };
  expect(serializeLifecycleOperation(operation(horizon)).horizon).toEqual(
    horizon,
  );
});
