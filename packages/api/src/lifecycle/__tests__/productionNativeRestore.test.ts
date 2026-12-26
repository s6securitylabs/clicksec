import { ProductionNativeRestore } from '@/lifecycle/productionNativeRestore';
import type { ReplayHorizon } from '@/lifecycle/replayContract';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 1,
};
const eventId = 'a'.repeat(64);
const horizon: Extract<ReplayHorizon, { profile: 'small-restore' }> = {
  profile: 'small-restore',
  owner,
  identity: { version: 'clicksec.event-id.v1', hash: 'b'.repeat(64), count: 1 },
  destination: {
    kind: 'clickhouse',
    destinationId: '70000000-0000-4000-8000-000000000011',
    duplicatePolicy: 'exact-id-logical',
  },
  source: {
    kind: 'manifest',
    manifestId: '70000000-0000-4000-8000-000000000012',
    manifestHash: 'c'.repeat(64),
    signal: 'logs',
    table: 'otel_logs',
  },
};
const raw = {
  Timestamp: '2020-01-02 03:04:05.123456789',
  Body: 'original',
  LogAttributes: {
    'clicksec.team_id': owner.teamId,
    'clicksec.pipeline_id': owner.pipelineId,
    'clicksec.event_id': eventId,
    'clicksec.event_id_version': 'clicksec.event-id.v1',
  },
};
const event = {
  teamId: owner.teamId,
  pipelineId: owner.pipelineId,
  eventId,
  eventIdVersion: 'clicksec.event-id.v1',
  bytes: 100,
  payload: {
    ...raw,
    archive_version: 'clicksec-native-archive.v1',
    archive_signal: 'logs',
    archive_table: 'otel_logs',
    team_id: owner.teamId,
    pipeline_id: owner.pipelineId,
    event_id: eventId,
    identity_version: 'clicksec.event-id.v1',
    event_time: raw.Timestamp,
  },
};
function client(rows: unknown[][]) {
  const query = jest.fn();
  for (const row of rows)
    query.mockResolvedValueOnce({ json: async () => row });
  const insert = jest.fn();
  return { query, insert };
}
const receipts = [
  '__clicksec_restore_receipt',
  '__clicksec_archive_identity',
  '__clicksec_archive_identity_version',
].map(name => ({ name }));
const columns = ['Timestamp', 'Body', 'LogAttributes'].map(name => ({ name }));
describe('native historical restore admission', () => {
  it('refuses automatic TTL and missing receipt schema before destination insertion', async () => {
    for (const observations of [
      [
        [
          {
            create_table_query: 'CREATE TABLE x TTL Timestamp + INTERVAL 1 DAY',
          },
        ],
      ],
      [[{ create_table_query: 'CREATE TABLE x' }], []],
    ]) {
      const native = client(observations);
      const restore = new ProductionNativeRestore(
        native,
        horizon,
        'default',
        () => 'receipt',
      );
      await expect(restore.insert('command', [event], 'nonce')).rejects.toThrow(
        /TTL|receipt schema/,
      );
      expect(native.insert).not.toHaveBeenCalled();
    }
  });
  it('refuses conflicting hot content without adding a collision to the native table', async () => {
    const native = client([
      [{ create_table_query: 'CREATE TABLE x' }],
      receipts,
      columns,
      [{ ...raw, Body: 'different', event_id: eventId }],
    ]);
    const restore = new ProductionNativeRestore(
      native,
      horizon,
      'default',
      () => 'receipt',
    );
    await expect(restore.insert('command', [event], 'nonce')).rejects.toThrow(
      'conflicts',
    );
    expect(native.insert).not.toHaveBeenCalled();
  });
  it('gives restored logs an arrival time that no alert rule looks at', async () => {
    const arrival = { name: '__clicksec_ingest_version' };
    for (const [installed, expected] of [
      [[...receipts, arrival], '1'],
      [receipts, undefined],
    ] as const) {
      const native = client([
        [{ create_table_query: 'CREATE TABLE x' }],
        [...installed],
        columns,
        [],
      ]);
      const restore = new ProductionNativeRestore(
        native,
        horizon,
        'default',
        () => 'receipt',
      );
      await restore.insert('command', [event], 'nonce');
      const [{ values }] = native.insert.mock.calls[0];
      expect(values).toHaveLength(1);
      expect(values[0].Body).toBe('original');
      expect(values[0].__clicksec_ingest_version).toBe(expected);
    }
  });
});
