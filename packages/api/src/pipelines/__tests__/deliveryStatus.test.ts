import {
  type DeliveryMetricPoint,
  deriveContinuousBacklogAge,
  deriveDestinationDeliveryStatus,
  type DestinationDeliveryObservation,
  worstKnownAvailability,
} from '@/pipelines/deliveryStatus';

const START_MS = Date.parse('2026-08-31T12:00:00.000Z');
const END_MS = START_MS + 60_000;
const STEP_SECONDS = 15;

const point = (seconds: number, value: number): DeliveryMetricPoint => ({
  timestamp: new Date(START_MS + seconds * 1000).toISOString(),
  value,
});

const counter = (last: number) => [point(45, 0), point(60, last)];
const gauge = (last: number) => [point(45, last), point(60, last)];

const observation = (
  overrides: Partial<DestinationDeliveryObservation> = {},
): DestinationDeliveryObservation => ({
  enabled: true,
  signals: ['logs', 'traces'],
  metrics: {
    sent: { logs: counter(30), traces: counter(15) },
    sendFailed: { logs: counter(0), traces: counter(0) },
    enqueueFailed: { logs: counter(0), traces: counter(0) },
    inFlight: { logs: gauge(0), traces: gauge(0) },
    queueSize: gauge(0),
    queueCapacity: gauge(100),
  },
  window: {
    start: new Date(START_MS).toISOString(),
    end: new Date(END_MS).toISOString(),
    sampleIntervalSeconds: STEP_SECONDS,
  },
  now: new Date(END_MS).toISOString(),
  staleAfterSeconds: 30,
  ...overrides,
});

describe('destination delivery status algebra', () => {
  it.each([
    ['healthy', observation(), 'healthy'],
    [
      'degraded backlog',
      observation({
        metrics: {
          ...observation().metrics,
          queueSize: gauge(25),
        },
      }),
      'degraded',
    ],
    [
      'failing send',
      observation({
        metrics: {
          ...observation().metrics,
          sendFailed: { logs: counter(2), traces: counter(0) },
        },
      }),
      'failing',
    ],
    [
      'failing enqueue drop',
      observation({
        metrics: {
          ...observation().metrics,
          enqueueFailed: { logs: counter(1), traces: counter(0) },
        },
      }),
      'failing',
    ],
    [
      'failing queue pressure',
      observation({
        metrics: {
          ...observation().metrics,
          queueSize: gauge(90),
        },
      }),
      'failing',
    ],
    [
      'stale',
      observation({ now: new Date(END_MS + 31_000).toISOString() }),
      'stale',
    ],
    [
      'unknown missing signal series',
      observation({
        metrics: {
          ...observation().metrics,
          sent: { logs: counter(30) },
        },
      }),
      'unknown',
    ],
    ['disabled', observation({ enabled: false, metrics: {} }), 'disabled'],
  ] as const)('classifies %s', (_name, input, expected) => {
    expect(deriveDestinationDeliveryStatus(input).effectiveStatus).toBe(
      expected,
    );
  });

  it('decomposes per-signal counters, throughput, queue pressure, and freshness', () => {
    const status = deriveDestinationDeliveryStatus(observation());

    expect(status.signals).toEqual({
      logs: {
        sent: 30,
        throughputPerSecond: 2,
        failureEvidence: {
          retry: { status: 'idle', inFlightRequests: 0 },
          terminal: { status: 'clear', failed: 0 },
          overflow: {
            status: 'clear',
            dropped: 0,
            payloadRecoverable: false,
            genericPayloadDlq: false,
          },
        },
      },
      traces: {
        sent: 15,
        throughputPerSecond: 1,
        failureEvidence: {
          retry: { status: 'idle', inFlightRequests: 0 },
          terminal: { status: 'clear', failed: 0 },
          overflow: {
            status: 'clear',
            dropped: 0,
            payloadRecoverable: false,
            genericPayloadDlq: false,
          },
        },
      },
    });
    expect(status.queue).toEqual({ size: 0, capacity: 100, pressure: 0 });
    expect(status.telemetry).toEqual({
      completeness: 'complete',
      freshness: 'fresh',
      observedAt: new Date(END_MS).toISOString(),
    });
  });

  it('keeps retry attempts, retrying work, terminal exhaustion, and proven overflow distinct', () => {
    const status = deriveDestinationDeliveryStatus(
      observation({
        metrics: {
          ...observation().metrics,
          sendFailed: { logs: counter(2), traces: counter(0) },
          enqueueFailed: { logs: counter(3), traces: counter(0) },
          inFlight: { logs: gauge(1), traces: gauge(0) },
        },
      }),
    );

    expect(status.signals.logs?.failureEvidence).toEqual({
      retry: { status: 'retrying', inFlightRequests: 1 },
      terminal: { status: 'observed', failed: 2 },
      overflow: {
        status: 'proven-drop',
        dropped: 3,
        payloadRecoverable: false,
        genericPayloadDlq: false,
      },
    });
    expect(status.signals.logs).not.toHaveProperty('sendFailures');
    expect(status.signals.logs).not.toHaveProperty('enqueueDrops');
  });

  it('uses not-observed with nullable values when lazy failure counters are absent', () => {
    const status = deriveDestinationDeliveryStatus(
      observation({
        metrics: {
          sent: { logs: counter(1), traces: counter(1) },
          inFlight: { logs: gauge(1), traces: gauge(0) },
          queueSize: gauge(1),
          queueCapacity: gauge(100),
        },
      }),
    );

    expect(status.effectiveStatus).toBe('degraded');
    expect(status.signals.logs?.failureEvidence).toEqual({
      retry: { status: 'retrying', inFlightRequests: 1 },
      terminal: { status: 'not-observed', failed: null },
      overflow: {
        status: 'not-observed',
        dropped: null,
        payloadRecoverable: false,
        genericPayloadDlq: false,
      },
    });
  });

  it('derives availability and backpressure from fresh sent and queue telemetry', () => {
    const status = deriveDestinationDeliveryStatus(
      observation({
        metrics: {
          sent: { logs: counter(1), traces: counter(1) },
          queueSize: gauge(0),
          queueCapacity: gauge(100),
        },
      }),
    );

    expect(status.availability).toBe('healthy');
    expect(status.telemetry).toEqual({
      completeness: 'partial',
      freshness: 'fresh',
      observedAt: new Date(END_MS).toISOString(),
    });
  });

  it('keeps a known terminal failure visible when another counter is not observed', () => {
    const status = deriveDestinationDeliveryStatus(
      observation({
        metrics: {
          sent: { logs: counter(1), traces: counter(1) },
          sendFailed: { logs: counter(2) },
          inFlight: { logs: gauge(0), traces: gauge(0) },
          queueSize: gauge(0),
          queueCapacity: gauge(100),
        },
      }),
    );

    expect(status.availability).toBe('healthy');
    expect(status.effectiveStatus).toBe('failing');
    expect(status.signals.logs).toMatchObject({
      failureEvidence: {
        terminal: { status: 'observed', failed: 2 },
        overflow: { status: 'not-observed', dropped: null },
      },
    });
  });

  it('keeps aggregate failure visible when a peer destination is unknown', () => {
    expect(worstKnownAvailability(['failing', 'unknown'])).toBe('failing');
  });

  it('uses known failure before unknown and excludes disabled destinations', () => {
    expect(
      worstKnownAvailability([
        'disabled',
        'healthy',
        'degraded',
        'failing',
        'stale',
        'unknown',
      ]),
    ).toBe('failing');
    expect(worstKnownAvailability(['disabled', 'healthy'])).toBe('healthy');
    expect(worstKnownAvailability(['disabled'])).toBe('unknown');
  });
});

describe('continuous backlog age algebra', () => {
  const lag = (
    queueSize: DeliveryMetricPoint[] | undefined,
    overrides: Partial<Pick<DestinationDeliveryObservation, 'now'>> = {},
  ) =>
    deriveContinuousBacklogAge({
      queueSize,
      window: observation().window,
      now: overrides.now ?? new Date(END_MS).toISOString(),
      staleAfterSeconds: 30,
    });

  it.each([
    [
      'clear queue',
      [point(0, 0), point(15, 0), point(30, 0), point(45, 0), point(60, 0)],
      { status: 'clear', ageSeconds: 0, lowerBound: false },
    ],
    [
      'continuous measured backlog',
      [point(0, 0), point(15, 4), point(30, 3), point(45, 2), point(60, 1)],
      { status: 'measured', ageSeconds: 45, lowerBound: false },
    ],
    [
      'retention-start backlog',
      [point(0, 5), point(15, 4), point(30, 3), point(45, 2), point(60, 1)],
      { status: 'lower-bound', ageSeconds: 60, lowerBound: true },
    ],
    [
      'drained queue',
      [point(0, 0), point(15, 4), point(30, 2), point(45, 1), point(60, 0)],
      { status: 'clear', ageSeconds: 0, lowerBound: false },
    ],
  ] as const)('reports %s', (_name, samples, expected) => {
    expect(lag([...samples])).toMatchObject(expected);
  });

  it('does not claim continuous age across a sample gap', () => {
    expect(
      lag([point(0, 0), point(15, 4), point(45, 2), point(60, 1)]),
    ).toMatchObject({
      status: 'unknown',
      ageSeconds: null,
      lowerBound: false,
      reason: 'sample-gap',
    });
  });

  it('reports stale data without converting it to zero', () => {
    expect(
      lag([point(45, 2), point(60, 1)], {
        now: new Date(END_MS + 31_000).toISOString(),
      }),
    ).toMatchObject({
      status: 'stale',
      ageSeconds: null,
      lowerBound: false,
      observedAt: new Date(END_MS).toISOString(),
    });
  });

  it('reports a missing series as unknown without a zero age', () => {
    expect(lag(undefined)).toMatchObject({
      status: 'unknown',
      ageSeconds: null,
      lowerBound: false,
      observedAt: null,
      reason: 'missing-series',
    });
  });

  it('always discloses observation time, requested window, and precision', () => {
    expect(lag([point(45, 0), point(60, 1)])).toMatchObject({
      basis: 'sampled-continuously-positive-queue-run',
      observedAt: new Date(END_MS).toISOString(),
      window: observation().window,
      precisionSeconds: STEP_SECONDS,
    });
  });

  it('publishes the continuousBacklogAge name with sampled precision and lower-bound truth', () => {
    const status = deriveDestinationDeliveryStatus(
      observation({
        metrics: {
          ...observation().metrics,
          queueSize: [
            point(0, 5),
            point(15, 4),
            point(30, 3),
            point(45, 2),
            point(60, 1),
          ],
        },
      }),
    );

    expect(status).toMatchObject({
      continuousBacklogAge: {
        status: 'lower-bound',
        ageSeconds: 60,
        lowerBound: true,
        observedAt: new Date(END_MS).toISOString(),
        precisionSeconds: STEP_SECONDS,
      },
    });
    expect(status).not.toHaveProperty('deliveryLag');
  });

  it.each([
    [observation({ metrics: {} }), 'unknown'],
    [observation({ now: new Date(END_MS + 31_000).toISOString() }), 'stale'],
  ] as const)(
    'never presents missing or stale data as healthy',
    (input, state) => {
      const status = deriveDestinationDeliveryStatus(input);
      expect(status.effectiveStatus).toBe(state);
      expect(status.continuousBacklogAge.ageSeconds).toBeNull();
    },
  );
});
