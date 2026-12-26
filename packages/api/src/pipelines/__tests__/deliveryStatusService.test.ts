import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { PipelineResponse } from '@/controllers/pipelines';
import { previewCollectorConfig } from '@/pipelines/compilerConfig';
import {
  type DeliveryMetricReader,
  type DeliveryMetricSnapshotQuery,
} from '@/pipelines/deliveryMetrics';
import {
  readPipelineDeliveryStatus,
  readPipelineDeliveryStatuses,
} from '@/pipelines/deliveryStatusService';
import { renderDestinationExporters } from '@/pipelines/destinationConfig';
import {
  destinationRuntimeIdentity,
  MAX_DESTINATION_RUNTIME_ID_LENGTH,
} from '@/pipelines/destinationRuntimeIdentity';
import {
  DESTINATION_CAPABILITIES,
  type PipelineDestination,
} from '@/pipelines/schema';

const NOW = new Date('2026-08-31T12:05:00.000Z');
const TEAM_ID = '507f1f77bcf86cd799439011';
const DESTINATION_A = '40000000-0000-4000-8000-000000000001';
const DESTINATION_B = '40000000-0000-4000-8000-000000000002';

const destination = (
  destinationId: string,
  name: string,
): Extract<PipelineDestination, { kind: 'otlp-http' }> => ({
  destinationId,
  name,
  kind: 'otlp-http',
  enabled: true,
  signals: ['logs'],
  endpoint: 'managed-gateway',
});

const pipeline = (
  id = 'pipeline-a',
  destinations: PipelineDestination[] = [
    destination(DESTINATION_A, 'primary'),
    destination(DESTINATION_B, 'secondary'),
  ],
): PipelineResponse => ({
  id,
  schemaVersion: 1,
  version: 1,
  name: id,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: destinations.map(item => ({ from: 'otlp-in', to: item.name })),
  destinations,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
});

const sampleReader = (
  reads: DeliveryMetricSnapshotQuery[],
): DeliveryMetricReader => ({
  readSnapshot: async query => {
    reads.push(query);
    const end = Date.parse(query.window.end);
    const rows = query.pipelines.flatMap(item =>
      item.destinations.flatMap(destination => {
        const runtimeId = destinationRuntimeIdentity({
          role: item.role,
          pipelineId: item.pipelineId,
          destinationId: destination.destinationId,
          destinationKind: destination.destinationKind,
        }).runtimeId;
        const metrics = [
          ['otelcol_exporter_sent_log_records', ''],
          ['otelcol_exporter_send_failed_log_records', ''],
          ['otelcol_exporter_enqueue_failed_log_records', ''],
          ['otelcol_exporter_in_flight_requests', 'logs'],
          ['otelcol_exporter_queue_size', ''],
          ['otelcol_exporter_queue_capacity', ''],
        ] as const;
        return metrics.flatMap(([metricName, dataType]) =>
          [end - 15_000, end].map(timestampMs => ({
            runtimeId,
            collectorInstanceId: 'collector-test',
            metricName,
            dataType,
            timestamp: new Date(timestampMs).toISOString(),
            value: metricName === 'otelcol_exporter_queue_capacity' ? 100 : 0,
          })),
        );
      }),
    );
    return { status: 'available', rows };
  },
});

describe('canonical delivery runtime identity', () => {
  const exporterId = (
    role: 'edge' | 'gateway',
    pipelineId: string,
    item: PipelineDestination,
  ) =>
    renderDestinationExporters(
      role,
      pipelineId,
      [item],
      previewCollectorConfig({ processorIds: [], processors: {} }),
      null,
      'display',
    ).exporterByName.get(item.name)!;

  it('separates the same destination UUID across roles and pipelines for exporter and metric identity', () => {
    const item = destination(DESTINATION_A, 'shared-destination');
    const edgeA = exporterId('edge', 'pipeline-a', item);
    const edgeB = exporterId('edge', 'pipeline-b', item);
    const gatewayA = exporterId('gateway', 'pipeline-a', item);

    expect(new Set([edgeA, edgeB, gatewayA]).size).toBe(3);
    expect(edgeA).toEqual(expect.stringContaining('edge'));
    expect(edgeA).toEqual(expect.stringContaining('pipeline-a'));
    expect(edgeA).toEqual(expect.stringContaining(DESTINATION_A));

    expect(
      destinationRuntimeIdentity({
        role: 'edge',
        pipelineId: 'pipeline-a',
        destinationId: DESTINATION_A,
        destinationKind: item.kind,
      }).runtimeId,
    ).toBe(edgeA);
    expect(
      destinationRuntimeIdentity({
        role: 'edge',
        pipelineId: 'pipeline-b',
        destinationId: DESTINATION_A,
        destinationKind: item.kind,
      }).runtimeId,
    ).toBe(edgeB);
    expect(
      destinationRuntimeIdentity({
        role: 'gateway',
        pipelineId: 'pipeline-a',
        destinationId: DESTINATION_A,
        destinationKind: item.kind,
      }).runtimeId,
    ).toBe(gatewayA);
  });

  it('renders one deterministic bounded identity sourced from destination capabilities', () => {
    const identity = destinationRuntimeIdentity({
      role: 'edge',
      pipelineId: 'pipeline-a',
      destinationId: DESTINATION_A,
      destinationKind: 'otlp-http',
    });

    expect(identity).toEqual({
      component: DESTINATION_CAPABILITIES['otlp-http'].component,
      runtimeId: `otlp_http/edge-pipeline-a-${DESTINATION_A}`,
    });
    expect(identity.runtimeId.length).toBeLessThanOrEqual(
      MAX_DESTINATION_RUNTIME_ID_LENGTH,
    );
    expect(
      destinationRuntimeIdentity({
        role: 'edge',
        pipelineId: 'pipeline-a',
        destinationId: DESTINATION_A,
        destinationKind: 'otlp-http',
      }),
    ).toEqual(identity);
    expect(
      destinationRuntimeIdentity({
        role: 'gateway',
        pipelineId: 'p'.repeat(64),
        destinationId: DESTINATION_A,
        destinationKind: 'splunk-hec',
      }).runtimeId.length,
    ).toBeLessThanOrEqual(MAX_DESTINATION_RUNTIME_ID_LENGTH);
  });

  it('sources compiler and reader component mapping from the capability registry', () => {
    const identitySource = readFileSync(
      path.resolve(__dirname, '../destinationRuntimeIdentity.ts'),
      'utf8',
    );
    const readerSource = readFileSync(
      path.resolve(__dirname, '../deliveryMetrics.ts'),
      'utf8',
    );
    const snapshotSource = readFileSync(
      path.resolve(__dirname, '../deliveryMetricSnapshot.ts'),
      'utf8',
    );
    const serviceSource = readFileSync(
      path.resolve(__dirname, '../deliveryStatusService.ts'),
      'utf8',
    );

    expect(DESTINATION_CAPABILITIES['otlp-http'].component).toBe('otlp_http');
    expect(identitySource).toContain('DESTINATION_CAPABILITIES');
    expect(`${readerSource}\n${snapshotSource}`).toContain(
      'destinationRuntimeIdentity',
    );
    expect(serviceSource).not.toMatch(/const destinationComponent\s*=/);
  });
});

describe('trusted batched delivery snapshot', () => {
  it('sums per-instance counter deltas and point-in-time gauges across scaling', async () => {
    const runtimeId = destinationRuntimeIdentity({
      role: 'edge',
      pipelineId: 'pipeline-a',
      destinationId: DESTINATION_A,
      destinationKind: 'otlp-http',
    }).runtimeId;
    const timestamps = [0, 15, 30, 45].map(seconds =>
      new Date(
        Date.parse('2026-08-31T12:04:00.000Z') + seconds * 1000,
      ).toISOString(),
    );
    const series = (
      collectorInstanceId: string,
      metricName: string,
      dataType: string,
      values: Array<number | undefined>,
    ) =>
      values.flatMap((value, index) => {
        if (value === undefined) return [];
        const timestamp = timestamps.at(index);
        if (timestamp == null) throw new Error('Missing metric timestamp');
        return [
          {
            runtimeId,
            collectorInstanceId,
            metricName,
            dataType,
            timestamp,
            value,
          },
        ];
      });
    const counterRows = (
      metricName: string,
      a: number[],
      b: Array<number | undefined>,
      c: Array<number | undefined>,
    ) => [
      ...series('collector-a', metricName, '', a),
      ...series('collector-b', metricName, '', b),
      ...series('collector-c', metricName, '', c),
    ];
    const rows = [
      ...counterRows(
        'otelcol_exporter_sent_log_records',
        [100, 110, 2, 7],
        [1_000, 1_004, undefined, undefined],
        [undefined, undefined, 5_000, 5_003],
      ),
      ...counterRows(
        'otelcol_exporter_send_failed_log_records',
        [10, 11, 1, 2],
        [20, 22, undefined, undefined],
        [undefined, undefined, 100, 102],
      ),
      ...counterRows(
        'otelcol_exporter_enqueue_failed_log_records',
        [0, 1, 0, 2],
        [5, 6, undefined, undefined],
        [undefined, undefined, 50, 51],
      ),
      ...series(
        'collector-a',
        'otelcol_exporter_in_flight_requests',
        'logs',
        [1, 2, 0, 1],
      ),
      ...series('collector-b', 'otelcol_exporter_in_flight_requests', 'logs', [
        3,
        4,
        undefined,
        undefined,
      ]),
      ...series('collector-c', 'otelcol_exporter_in_flight_requests', 'logs', [
        undefined,
        undefined,
        5,
        6,
      ]),
      ...series('collector-a', 'otelcol_exporter_queue_size', '', [2, 3, 4, 5]),
      ...series('collector-b', 'otelcol_exporter_queue_size', '', [
        4,
        5,
        undefined,
        undefined,
      ]),
      ...series('collector-c', 'otelcol_exporter_queue_size', '', [
        undefined,
        undefined,
        7,
        8,
      ]),
      ...series(
        'collector-a',
        'otelcol_exporter_queue_capacity',
        '',
        [10, 10, 10, 10],
      ),
      ...series('collector-b', 'otelcol_exporter_queue_capacity', '', [
        20,
        20,
        undefined,
        undefined,
      ]),
      ...series('collector-c', 'otelcol_exporter_queue_capacity', '', [
        undefined,
        undefined,
        30,
        30,
      ]),
    ];
    const reader: DeliveryMetricReader = {
      readSnapshot: async () => ({ status: 'available', rows }),
    };

    const result = await readPipelineDeliveryStatus(
      TEAM_ID,
      pipeline('pipeline-a', [destination(DESTINATION_A, 'primary')]),
      NOW,
      reader,
    );

    expect(result.destinations[0].signals.logs).toMatchObject({
      sent: 24,
      failureEvidence: {
        terminal: { status: 'observed', failed: 7 },
        overflow: { status: 'proven-drop', dropped: 5 },
        retry: { status: 'retrying', inFlightRequests: 7 },
      },
    });
    expect(result.destinations[0].queue).toEqual({
      size: 13,
      capacity: 40,
      pressure: 13 / 40,
    });
  });

  it('performs exactly one bounded read for a team and window', async () => {
    const reads: DeliveryMetricSnapshotQuery[] = [];

    await readPipelineDeliveryStatus(
      TEAM_ID,
      pipeline(),
      NOW,
      sampleReader(reads),
    );

    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      teamId: TEAM_ID,
      window: {
        start: '2026-08-31T12:00:00.000Z',
        end: NOW.toISOString(),
        sampleIntervalSeconds: 15,
      },
    });
  });

  it('requests every destination and metric in that single batch', async () => {
    const reads: DeliveryMetricSnapshotQuery[] = [];

    await readPipelineDeliveryStatus(
      TEAM_ID,
      pipeline(),
      NOW,
      sampleReader(reads),
    );

    const batch = JSON.stringify(reads[0]);
    expect(batch).toContain(DESTINATION_A);
    expect(batch).toContain(DESTINATION_B);
    expect(batch).toContain('logs');
    expect(reads[0].pipelines[0].destinations).toHaveLength(2);
  });

  it('uses one team/window read across multiple owned pipelines', async () => {
    const reads: DeliveryMetricSnapshotQuery[] = [];

    const result = await readPipelineDeliveryStatuses(
      TEAM_ID,
      [pipeline('pipeline-a'), pipeline('pipeline-b')],
      NOW,
      sampleReader(reads),
    );

    expect(reads).toHaveLength(1);
    expect(reads[0].pipelines).toHaveLength(2);
    expect(result.map(item => item.pipelineId)).toEqual([
      'pipeline-a',
      'pipeline-b',
    ]);
    expect(
      result.every(item => item.worstKnownAvailability === 'healthy'),
    ).toBe(true);
  });

  it('returns an explicit unavailable snapshot when the single batch read fails', async () => {
    const reader: DeliveryMetricReader = {
      readSnapshot: async () => {
        throw new Error('bounded snapshot query failed');
      },
    };

    await expect(
      readPipelineDeliveryStatus(TEAM_ID, pipeline(), NOW, reader),
    ).resolves.toMatchObject({
      telemetry: {
        snapshot: { status: 'unavailable', reason: 'query-failed' },
        unknown: true,
      },
    });
  });

  it('returns an explicit unavailable snapshot when the batch has no rows', async () => {
    const reader: DeliveryMetricReader = {
      readSnapshot: async () => ({ status: 'unavailable', reason: 'missing' }),
    };

    await expect(
      readPipelineDeliveryStatus(TEAM_ID, pipeline(), NOW, reader),
    ).resolves.toMatchObject({
      telemetry: {
        snapshot: { status: 'unavailable', reason: 'missing' },
        unknown: true,
      },
    });
  });

  it('marks the tenant-writable delivery snapshot advisory', async () => {
    const result = await readPipelineDeliveryStatus(
      TEAM_ID,
      pipeline(),
      NOW,
      sampleReader([]),
    );

    expect(result.telemetry.snapshot).toEqual({
      status: 'available',
      provenance: 'advisory',
    });
    expect(JSON.stringify(result.telemetry)).not.toContain('trusted');
  });
});
