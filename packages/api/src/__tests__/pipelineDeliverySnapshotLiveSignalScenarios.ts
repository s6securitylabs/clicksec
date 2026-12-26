import { sendSyslog, waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  FAILING_ID,
  PEER_ID,
  type PipelineDeliverySnapshotLiveFixture,
  requireRecord,
} from '@/__tests__/pipelineDeliverySnapshotLiveFixture';
import { metricValue } from '@/__tests__/pipelineRetryOverflowLiveTestUtils';

export const proveProvenanceAndHealthyPeer = async (
  fixture: PipelineDeliverySnapshotLiveFixture,
) => {
  const marker = 'CLICKSEC-07B04-BASELINE-FAILING';
  await sendSyslog(fixture.ownerFailingPort, marker);
  await waitFor(async () =>
    fixture.failingSink.attempts.some(attempt =>
      attempt.body.includes(Buffer.from(marker)),
    ),
  );
  await waitFor(async () => fixture.peerSink.attempts.length > 0, 45_000);
  expect(
    fixture.peerSink.attempts.some(attempt =>
      attempt.body.includes(Buffer.from(marker)),
    ),
  ).toBe(false);
  await fixture.waitForRows(
    'otel_metrics_sum',
    fixture.ownerTeamId,
    fixture.failingRuntimeId,
    'otelcol_exporter_sent_log_records',
    2,
  );
  await fixture.waitForRows(
    'otel_metrics_sum',
    fixture.ownerTeamId,
    fixture.peerRuntimeId,
    'otelcol_exporter_sent_metric_points',
    2,
  );
  const parsedProvenance: unknown = JSON.parse(
    await fixture.query(
      `SELECT Attributes['clicksec_team_id'] AS teamId, Attributes['clicksec_role'] AS role, Attributes['clicksec_pipeline_id'] AS pipelineId, Attributes['clicksec_destination_id'] AS destinationId, Attributes['clicksec_runtime_id'] AS runtimeId, Attributes['clicksec_runtime_source'] AS runtimeSource, Attributes['clicksec_runtime_identity_version'] AS identityVersion, ResourceAttributes['service.instance.id'] AS instanceId FROM default.otel_metrics_sum WHERE Attributes['clicksec_team_id'] = '${fixture.ownerTeamId}' AND Attributes['clicksec_runtime_id'] = '${fixture.failingRuntimeId}' LIMIT 1 FORMAT JSONEachRow`,
    ),
  );
  const provenance = requireRecord(parsedProvenance, 'provenance row');
  expect(provenance).toEqual({
    teamId: fixture.ownerTeamId,
    role: 'gateway',
    pipelineId: fixture.pipelineId,
    destinationId: FAILING_ID,
    runtimeId: fixture.failingRuntimeId,
    runtimeSource: 'collector-self-telemetry',
    identityVersion: 'destination-v1',
    instanceId: expect.any(String),
  });
  const instanceId: unknown = Reflect.get(provenance, 'instanceId');
  expect(typeof instanceId).toBe('string');
  expect(String(instanceId).length).toBeGreaterThan(0);

  const queryStart = await fixture.query('SELECT toString(now64(6))');
  const response = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  await fixture.query('SYSTEM FLUSH LOGS');
  const queryCount = Number(
    await fixture.query(
      `SELECT count() FROM system.query_log WHERE type = 'QueryFinish' AND event_time_microseconds >= parseDateTime64BestEffort('${queryStart}') AND position(query, concat('SELECT runtimeId', ', collectorInstanceId')) > 0 AND position(query, 'clicksec_runtime_source') > 0`,
    ),
  );
  expect(queryCount).toBe(1);
  expect(response.body).toMatchObject({
    pipelineId: fixture.pipelineId,
    worstKnownAvailability: 'healthy',
    telemetry: {
      status: 'partial',
      unknown: true,
      snapshot: { status: 'available', provenance: 'advisory' },
    },
  });
  for (const [id, signal] of [
    [FAILING_ID, 'logs'],
    [PEER_ID, 'metrics'],
  ] as const) {
    expect(fixture.destination(response.body, id)).toMatchObject({
      availability: 'healthy',
      effectiveStatus: 'healthy',
      telemetry: { completeness: 'partial', freshness: 'fresh' },
      signals: {
        [signal]: {
          failureEvidence: {
            terminal: { status: 'not-observed', failed: null },
            overflow: { status: 'not-observed', dropped: null },
          },
        },
      },
    });
  }
  fixture.evidence.scenarios.push({
    name: 'provenance-and-peer-baseline',
    at: new Date().toISOString(),
    queryCount,
    statuses: ['healthy', 'healthy'],
    telemetry: 'partial-not-observed-errors',
    instanceId,
  });
};

export const proveTerminalAndDropIsolation = async (
  fixture: PipelineDeliverySnapshotLiveFixture,
) => {
  fixture.failingSink.setFailing(true);
  const failedBefore = metricValue(
    await fixture.metrics(),
    'otelcol_exporter_send_failed_log_records',
    fixture.failingRuntimeId,
  );
  for (const index of [1, 2]) {
    const before = metricValue(
      await fixture.metrics(),
      'otelcol_exporter_send_failed_log_records',
      fixture.failingRuntimeId,
    );
    await sendSyslog(
      fixture.ownerFailingPort,
      `CLICKSEC-07B04-TERMINAL-${String(index).padStart(4, '0')}`,
    );
    await waitFor(
      async () =>
        metricValue(
          await fixture.metrics(),
          'otelcol_exporter_send_failed_log_records',
          fixture.failingRuntimeId,
        ) > before,
      20_000,
    );
    await fixture.waitForRows(
      'otel_metrics_sum',
      fixture.ownerTeamId,
      fixture.failingRuntimeId,
      'otelcol_exporter_send_failed_log_records',
      index,
    );
  }
  const response = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  expect(fixture.destination(response.body, FAILING_ID)).toMatchObject({
    effectiveStatus: 'failing',
    telemetry: { completeness: 'partial', freshness: 'fresh' },
    signals: {
      logs: {
        failureEvidence: {
          terminal: { status: 'observed', failed: expect.any(Number) },
          overflow: { status: 'not-observed', dropped: null },
        },
      },
    },
  });
  expect(fixture.destination(response.body, PEER_ID)).toMatchObject({
    availability: 'healthy',
    effectiveStatus: 'healthy',
  });

  fixture.failingSink.setHolding(true);
  const dropBefore = metricValue(
    await fixture.metrics(),
    'otelcol_exporter_enqueue_failed_log_records',
    fixture.failingRuntimeId,
  );
  const overflowIds = Array.from(
    { length: 4 },
    (_, index) => `CLICKSEC-07B04-DROP-${index + 1}`,
  );
  await Promise.all(
    overflowIds.map(id => sendSyslog(fixture.ownerFailingPort, id)),
  );
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_enqueue_failed_log_records',
        fixture.failingRuntimeId,
      ) > dropBefore,
  );
  const dropAfter = metricValue(
    await fixture.metrics(),
    'otelcol_exporter_enqueue_failed_log_records',
    fixture.failingRuntimeId,
  );
  expect(
    fixture.peerSink.attempts.some(attempt =>
      overflowIds.some(id => attempt.body.includes(Buffer.from(id))),
    ),
  ).toBe(false);
  fixture.failingSink.setFailing(false);
  fixture.failingSink.releaseHeld(503);
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_queue_size',
        fixture.failingRuntimeId,
      ) === 0,
    30_000,
  );
  fixture.evidence.scenarios.push({
    name: 'terminal-and-drop-isolation',
    at: new Date().toISOString(),
    sendFailedDelta:
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_send_failed_log_records',
        fixture.failingRuntimeId,
      ) - failedBefore,
    enqueueFailedDelta: dropAfter - dropBefore,
    failingStatus: 'failing',
    peerStatus: 'healthy',
  });
};
