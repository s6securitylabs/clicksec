import {
  execFile,
  sendSyslog,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  FAILING_ID,
  pipelineDefinition,
  type PipelineDeliverySnapshotLiveFixture,
  requirePropertyNumber,
  requirePropertyRecord,
  SAMPLE_SECONDS,
} from '@/__tests__/pipelineDeliverySnapshotLiveFixture';
import { metricValue } from '@/__tests__/pipelineRetryOverflowLiveTestUtils';
import { deriveContinuousBacklogAge } from '@/pipelines/continuousBacklogAge';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';

export const proveBacklogAndMutation = async (
  fixture: PipelineDeliverySnapshotLiveFixture,
) => {
  await waitFor(async () => {
    const rows = await fixture.metricRows(
      'otel_metrics_gauge',
      fixture.ownerTeamId,
      fixture.failingRuntimeId,
      'otelcol_exporter_queue_size',
    );
    return rows.at(-1)?.value === 0;
  }, 45_000);
  fixture.failingSink.setHolding(true);
  const backlogBucketStart =
    Math.floor(Date.now() / (SAMPLE_SECONDS * 1000)) * SAMPLE_SECONDS * 1000;
  await sendSyslog(fixture.ownerFailingPort, 'CLICKSEC-07B04-BACKLOG-1');
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_in_flight_requests',
        fixture.failingRuntimeId,
        'logs',
      ) > 0,
  );
  for (let index = 2; index <= 10; index += 1) {
    await sendSyslog(
      fixture.ownerFailingPort,
      `CLICKSEC-07B04-BACKLOG-${index}`,
    );
    if (
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_queue_size',
        fixture.failingRuntimeId,
      ) === 2
    ) {
      break;
    }
  }
  let liveQueueSize = 0;
  await waitFor(async () => {
    liveQueueSize = metricValue(
      await fixture.metrics(),
      'otelcol_exporter_queue_size',
      fixture.failingRuntimeId,
    );
    return liveQueueSize === 2;
  });

  const conflict = await fixture.owner.agent
    .put(`/pipelines/${fixture.pipelineId}`)
    .send(fixture.mutateEndpoint('blocked-nonzero'));
  expect(conflict).toMatchObject({
    status: 409,
    body: {
      message: PIPELINE_REFUSAL_MESSAGES['on-gateway'],
      reason: 'phase8-drain-required',
    },
  });

  let positiveRows: Array<{ timestamp: string; value: number }> = [];
  await waitFor(async () => {
    positiveRows = (
      await fixture.metricRows(
        'otel_metrics_gauge',
        fixture.ownerTeamId,
        fixture.failingRuntimeId,
        'otelcol_exporter_queue_size',
      )
    ).filter(
      row => row.value > 0 && Date.parse(row.timestamp) >= backlogBucketStart,
    );
    return positiveRows.length >= 3;
  }, 75_000);
  const response = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  const failing = fixture.destination(response.body, FAILING_ID);
  expect(failing).toMatchObject({
    availability: 'degraded',
    effectiveStatus: 'failing',
    queue: { capacity: 2 },
    continuousBacklogAge: {
      status: 'measured',
      ageSeconds: expect.any(Number),
      lowerBound: false,
      precisionSeconds: SAMPLE_SECONDS,
    },
  });
  expect(
    requirePropertyNumber(requirePropertyRecord(failing, 'queue'), 'size'),
  ).toBeGreaterThan(0);
  const lowerBound = deriveContinuousBacklogAge({
    queueSize: positiveRows,
    window: {
      start: positiveRows[0].timestamp,
      end: positiveRows.at(-1)!.timestamp,
      sampleIntervalSeconds: SAMPLE_SECONDS,
    },
    now: positiveRows.at(-1)!.timestamp,
    staleAfterSeconds: 30,
  });
  expect(lowerBound).toMatchObject({
    status: 'lower-bound',
    lowerBound: true,
    precisionSeconds: SAMPLE_SECONDS,
  });

  fixture.failingSink.releaseHeld(200);
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(),
        'otelcol_exporter_queue_size',
        fixture.failingRuntimeId,
      ) === 0,
    30_000,
  );
  await waitFor(async () => {
    const rows = await fixture.metricRows(
      'otel_metrics_gauge',
      fixture.ownerTeamId,
      fixture.failingRuntimeId,
      'otelcol_exporter_queue_size',
    );
    return rows.at(-1)?.value === 0;
  }, 45_000);
  const drainedConflict = await fixture.owner.agent
    .put(`/pipelines/${fixture.pipelineId}`)
    .send(fixture.mutateEndpoint('blocked-after-drain'))
    .expect(409);
  expect(drainedConflict.body).toEqual({
    message: PIPELINE_REFUSAL_MESSAGES['on-gateway'],
    reason: 'phase8-drain-required',
  });
  await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}`)
    .expect(200)
    .expect(({ body }) => expect(body).toMatchObject({ version: 1 }));
  const age = requirePropertyRecord(failing, 'continuousBacklogAge');
  fixture.evidence.scenarios.push({
    name: 'backlog-and-mutation-boundary',
    firstPositiveAt: positiveRows[0].timestamp,
    lastPositiveAt: positiveRows.at(-1)!.timestamp,
    positiveSampleCount: positiveRows.length,
    precisionSeconds: SAMPLE_SECONDS,
    apiAgeStatus: Reflect.get(age, 'status'),
    controlledAgeStatus: lowerBound.status,
    mutationStatuses: {
      backlogObserved: 409,
      afterDrain: 409,
    },
    restoredQueueSize: 0,
  });
};

export const proveForeignTeamIsolation = async (
  fixture: PipelineDeliverySnapshotLiveFixture,
) => {
  const before = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  const failedBefore = terminalFailures(
    fixture.destination(before.body, FAILING_ID),
  );
  fixture.failingSink.setHolding(true);
  await sendSyslog(fixture.foreignFailingPort, 'CLICKSEC-07B04-FOREIGN-1');
  await sendSyslog(fixture.foreignFailingPort, 'CLICKSEC-07B04-FOREIGN-2');
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(fixture.foreignCollector),
        'otelcol_exporter_queue_size',
        fixture.failingRuntimeId,
      ) > 0,
  );
  await waitFor(async () => {
    const rows = await fixture.metricRows(
      'otel_metrics_gauge',
      fixture.foreignTeamId,
      fixture.failingRuntimeId,
      'otelcol_exporter_queue_size',
    );
    return rows.some(row => row.value > 0);
  }, 45_000);
  const response = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  const ownerFailing = fixture.destination(response.body, FAILING_ID);
  expect(ownerFailing.queue).toMatchObject({ size: 0 });
  expect(terminalFailures(ownerFailing)).toBe(failedBefore);
  fixture.failingSink.releaseHeld(200);
  await waitFor(
    async () =>
      metricValue(
        await fixture.metrics(fixture.foreignCollector),
        'otelcol_exporter_queue_size',
        fixture.failingRuntimeId,
      ) === 0,
  );
  fixture.evidence.scenarios.push({
    name: 'foreign-team-isolation',
    at: new Date().toISOString(),
    foreignQueue: 'positive',
    ownerQueue: 0,
    ownerTerminalDelta: 0,
  });
};

export const proveStaleAndMissingTruth = async (
  fixture: PipelineDeliverySnapshotLiveFixture,
) => {
  const missing = await fixture.owner.agent
    .post('/pipelines')
    .send({
      ...pipelineDefinition(fixture.ownerFailingPort, fixture.ownerPeerPort),
      name: 'No observed runtime',
    })
    .expect(201)
    .then(response => response.body);
  const missingStatus = await fixture.owner.agent
    .get(`/pipelines/${missing.id}/delivery`)
    .expect(200);
  expect(missingStatus.body).toMatchObject({
    worstKnownAvailability: 'unknown',
    telemetry: {
      status: 'not-observed',
      unknown: true,
      snapshot: { status: 'unavailable', reason: 'missing' },
    },
  });
  expect(fixture.destination(missingStatus.body, FAILING_ID)).toMatchObject({
    availability: 'unknown',
    queue: { size: null, capacity: null, pressure: null },
    continuousBacklogAge: {
      status: 'unknown',
      ageSeconds: null,
      reason: 'missing-series',
    },
    signals: {
      logs: {
        sent: null,
        failureEvidence: {
          terminal: { status: 'not-observed', failed: null },
          overflow: { status: 'not-observed', dropped: null },
        },
      },
    },
  });
  await execFile('docker', ['rm', '-f', fixture.ownerCollector]);
  const latest = await fixture
    .metricRows(
      'otel_metrics_gauge',
      fixture.ownerTeamId,
      fixture.failingRuntimeId,
      'otelcol_exporter_queue_size',
    )
    .then(rows => Date.parse(rows.at(-1)!.timestamp));
  await waitFor(async () => Date.now() - latest > 31_000, 45_000);
  const stale = await fixture.owner.agent
    .get(`/pipelines/${fixture.pipelineId}/delivery`)
    .expect(200);
  expect(fixture.destination(stale.body, FAILING_ID)).toMatchObject({
    availability: 'stale',
    effectiveStatus: 'failing',
    telemetry: { freshness: 'stale' },
    continuousBacklogAge: { status: 'stale' },
  });
  fixture.evidence.scenarios.push({
    name: 'stale-and-missing',
    lastOwnerSampleAt: new Date(latest).toISOString(),
    observedAt: new Date().toISOString(),
    staleAvailability: 'stale',
    staleEffectiveStatus: 'failing',
    missingAvailability: 'unknown',
    missingQueueSize: null,
  });
  fixture.evidence.scenarioCount = fixture.evidence.scenarios.length;
};

const terminalFailures = (destination: Record<string, unknown>) =>
  requirePropertyNumber(
    requirePropertyRecord(
      requirePropertyRecord(
        requirePropertyRecord(
          requirePropertyRecord(destination, 'signals'),
          'logs',
        ),
        'failureEvidence',
      ),
      'terminal',
    ),
    'failed',
  );
