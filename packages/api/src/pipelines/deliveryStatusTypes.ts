import type {
  PipelineDestination,
  PipelineSignal,
} from '@/pipelines/destinations';

export type DeliveryMetricPoint = { timestamp: string; value: number };
export type DeliverySampleWindow = {
  start: string;
  end: string;
  sampleIntervalSeconds: number;
};

export type DeliveryAvailability =
  | 'healthy'
  | 'degraded'
  | 'failing'
  | 'stale'
  | 'unknown'
  | 'disabled';

export type ContinuousBacklogAge = {
  basis: 'sampled-continuously-positive-queue-run';
  status: 'clear' | 'measured' | 'lower-bound' | 'stale' | 'unknown';
  ageSeconds: number | null;
  lowerBound: boolean;
  observedAt: string | null;
  window: DeliverySampleWindow;
  precisionSeconds: number;
  reason?:
    | 'missing-series'
    | 'sample-gap'
    | 'invalid-series'
    | 'no-enabled-destinations'
    | 'query-bounds-exceeded'
    | 'disabled';
};

export type DeliveryTelemetry = {
  completeness: 'complete' | 'partial' | 'not-observed';
  freshness: 'fresh' | 'stale' | 'unknown';
  observedAt: string | null;
};

export type DeliveryTelemetrySummary = {
  status: 'complete' | 'partial' | 'not-observed';
  unknown: boolean;
};

export type PipelineDeliveryTelemetry = DeliveryTelemetrySummary & {
  snapshot: DeliverySnapshot;
};

export type SignalMetrics = Partial<
  Record<PipelineSignal, DeliveryMetricPoint[]>
>;
export type DestinationDeliveryObservation = {
  enabled: boolean;
  signals: PipelineSignal[];
  metrics: Partial<{
    sent: SignalMetrics;
    sendFailed: SignalMetrics;
    enqueueFailed: SignalMetrics;
    inFlight: SignalMetrics;
    queueSize: DeliveryMetricPoint[];
    queueCapacity: DeliveryMetricPoint[];
  }>;
  window: DeliverySampleWindow;
  now: string;
  staleAfterSeconds: number;
};

export type SignalFailureEvidence = {
  retry: {
    status: 'idle' | 'retrying' | 'not-observed';
    inFlightRequests: number | null;
  };
  terminal: {
    status: 'clear' | 'observed' | 'not-observed';
    failed: number | null;
  };
  overflow: {
    status: 'clear' | 'proven-drop' | 'not-observed';
    dropped: number | null;
    payloadRecoverable: false;
    genericPayloadDlq: false;
  };
};

export type DestinationDeliveryStatus = {
  measurementUnit?: 'archive-records';
  availability: DeliveryAvailability;
  effectiveStatus: DeliveryAvailability;
  telemetry: DeliveryTelemetry;
  signals: Partial<
    Record<
      PipelineSignal,
      {
        sent: number | null;
        throughputPerSecond: number | null;
        failureEvidence: SignalFailureEvidence;
      }
    >
  >;
  queue: {
    size: number | null;
    capacity: number | null;
    pressure: number | null;
  };
  continuousBacklogAge: ContinuousBacklogAge;
};

export type DeliverySnapshot =
  | { status: 'available'; provenance: 'advisory' }
  | {
      status: 'unavailable';
      provenance: 'advisory';
      reason: 'missing' | 'query-failed' | 'unavailable';
    };

export type PipelineDeliveryStatus = {
  pipelineId: string;
  worstKnownAvailability: Exclude<DeliveryAvailability, 'disabled'>;
  telemetry: PipelineDeliveryTelemetry;
  destinations: Array<
    Pick<PipelineDestination, 'destinationId' | 'name' | 'kind' | 'enabled'> &
      DestinationDeliveryStatus
  >;
};
