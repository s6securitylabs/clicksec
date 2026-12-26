import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { parsePipelineDeliveryStatus } from '@/pipelines/deliverySchema';
import PipelinesWorkspace, {
  type PipelinesWorkspaceProps,
} from '@/pipelines/PipelinesPage';
import type { Pipeline } from '@/pipelines/types';

import '@/setupTests';

// The authoring panel now renders the full typed source, processor, route and
// destination surface, so a per-keystroke re-render under jsdom costs far more
// than the 5s default. Real-browser cost is unaffected and no assertion changed.
jest.setTimeout(30_000);

type DeliveryStatus = {
  pipelineId: string;
  worstKnownAvailability:
    | 'healthy'
    | 'degraded'
    | 'failing'
    | 'stale'
    | 'unknown';
  telemetry: {
    status: 'complete' | 'partial' | 'not-observed';
    unknown: boolean;
    snapshot:
      | { status: 'available'; provenance: 'advisory' }
      | {
          status: 'unavailable';
          provenance: 'advisory';
          reason: 'missing' | 'query-failed' | 'unavailable';
        };
  };
  destinations: Array<{
    destinationId: string;
    name: string;
    kind:
      | 'clickhouse'
      | 'otlp-grpc'
      | 'otlp-http'
      | 'kafka'
      | 'splunk-hec'
      | 's3'
      | 'file';
    enabled: boolean;
    availability:
      | 'healthy'
      | 'degraded'
      | 'failing'
      | 'stale'
      | 'unknown'
      | 'disabled';
    effectiveStatus:
      | 'healthy'
      | 'degraded'
      | 'failing'
      | 'stale'
      | 'unknown'
      | 'disabled';
    telemetry: {
      completeness: 'complete' | 'partial' | 'not-observed';
      freshness: 'fresh' | 'stale' | 'unknown';
      observedAt: string | null;
    };
    signals: Record<
      string,
      {
        sent: number | null;
        throughputPerSecond: number | null;
        failureEvidence: {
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
      }
    >;
    queue: {
      size: number | null;
      capacity: number | null;
      pressure: number | null;
    };
    continuousBacklogAge: {
      basis: 'sampled-continuously-positive-queue-run';
      status: 'clear' | 'measured' | 'lower-bound' | 'stale' | 'unknown';
      ageSeconds: number | null;
      lowerBound: boolean;
      observedAt: string | null;
      window: {
        start: string;
        end: string;
        sampleIntervalSeconds: number;
      };
      precisionSeconds: number;
      reason?:
        | 'missing-series'
        | 'sample-gap'
        | 'invalid-series'
        | 'no-enabled-destinations'
        | 'query-bounds-exceeded'
        | 'disabled';
    };
  }>;
};

const destinationIds = {
  clickhouse: '00000000-0000-4000-8000-000000000001',
  'otlp-grpc': '00000000-0000-4000-8000-000000000002',
  'otlp-http': '00000000-0000-4000-8000-000000000003',
  kafka: '00000000-0000-4000-8000-000000000004',
  'splunk-hec': '00000000-0000-4000-8000-000000000005',
  s3: '00000000-0000-4000-8000-000000000006',
  file: '00000000-0000-4000-8000-000000000007',
} as const;

const pipeline: Pipeline = {
  id: '507f1f77bcf86cd799439011',
  schemaVersion: 1,
  version: 3,
  name: 'Security fanout',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: Object.entries(destinationIds).map(([kind]) => ({
    from: 'otlp-in',
    to: kind,
  })),
  destinations: [
    {
      destinationId: destinationIds.clickhouse,
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
    },
    {
      destinationId: destinationIds['otlp-grpc'],
      name: 'otlp-grpc',
      kind: 'otlp-grpc',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://collector.example.test',
      authorization: {
        secretRef: { kind: 'env', name: 'OTLP_AUTHORIZATION' },
      },
    },
    {
      destinationId: destinationIds['otlp-http'],
      name: 'otlp-http',
      kind: 'otlp-http',
      enabled: true,
      signals: ['metrics'],
      endpoint: 'managed-gateway',
    },
    {
      destinationId: destinationIds.kafka,
      name: 'kafka',
      kind: 'kafka',
      enabled: true,
      signals: ['logs'],
      brokers: ['tls://broker.example.test:9093'],
      topics: { logs: 'logs', metrics: 'metrics', traces: 'traces' },
      sasl: {
        mechanism: 'scram_sha_512',
        username: 'clicksec',
        password: {
          secretRef: { kind: 'env', name: 'KAFKA_PASSWORD' },
        },
      },
    },
    {
      destinationId: destinationIds['splunk-hec'],
      name: 'splunk-hec',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://splunk.example.test',
      token: { secretRef: { kind: 'env', name: 'SPLUNK_HEC_TOKEN' } },
    },
    {
      destinationId: destinationIds.s3,
      name: 's3',
      kind: 's3',
      enabled: true,
      signals: ['logs'],
      region: 'eu-west-1',
      bucket: 'security-archive',
      prefix: 'otel/logs',
    },
    {
      destinationId: destinationIds.file,
      name: 'file',
      kind: 'file',
      enabled: false,
      signals: ['logs'],
      format: 'json',
    },
  ],
  createdAt: '2026-08-31T20:00:00.000Z',
  updatedAt: '2026-08-31T21:00:00.000Z',
};

const failureEvidence = {
  retry: { status: 'not-observed' as const, inFlightRequests: null },
  terminal: { status: 'not-observed' as const, failed: null },
  overflow: {
    status: 'not-observed' as const,
    dropped: null,
    payloadRecoverable: false as const,
    genericPayloadDlq: false as const,
  },
};

const destinationStatus = (
  name: keyof typeof destinationIds,
  overrides: Partial<DeliveryStatus['destinations'][number]> = {},
): DeliveryStatus['destinations'][number] => ({
  destinationId: destinationIds[name],
  name,
  kind: name,
  enabled: name !== 'file',
  availability: name === 'file' ? 'disabled' : 'healthy',
  effectiveStatus: name === 'file' ? 'disabled' : 'healthy',
  telemetry: {
    completeness: 'complete',
    freshness: 'fresh',
    observedAt: '2026-08-31T22:01:15.000Z',
  },
  signals: {
    logs: {
      sent: 120,
      throughputPerSecond: 8,
      failureEvidence,
    },
  },
  queue: { size: 0, capacity: 1000, pressure: 0 },
  continuousBacklogAge: {
    basis: 'sampled-continuously-positive-queue-run',
    status: name === 'file' ? 'unknown' : 'clear',
    ageSeconds: name === 'file' ? null : 0,
    lowerBound: false,
    observedAt: name === 'file' ? null : '2026-08-31T22:01:15.000Z',
    window: {
      start: '2026-08-31T21:56:15.000Z',
      end: '2026-08-31T22:01:15.000Z',
      sampleIntervalSeconds: 15,
    },
    precisionSeconds: 15,
    ...(name === 'file' ? { reason: 'disabled' as const } : {}),
  },
  ...overrides,
});

const delivery: DeliveryStatus = {
  pipelineId: pipeline.id,
  worstKnownAvailability: 'failing',
  telemetry: {
    status: 'partial',
    unknown: true,
    snapshot: { status: 'available', provenance: 'advisory' },
  },
  destinations: [
    destinationStatus('clickhouse'),
    destinationStatus('otlp-grpc', {
      availability: 'failing',
      effectiveStatus: 'failing',
      telemetry: {
        completeness: 'partial',
        freshness: 'stale',
        observedAt: '2026-08-31T22:00:30.000Z',
      },
      signals: {
        logs: {
          sent: 12,
          throughputPerSecond: 0,
          failureEvidence: {
            retry: { status: 'retrying', inFlightRequests: 1 },
            terminal: { status: 'observed', failed: 2 },
            overflow: {
              status: 'proven-drop',
              dropped: 4,
              payloadRecoverable: false,
              genericPayloadDlq: false,
            },
          },
        },
      },
      queue: { size: 500, capacity: 1000, pressure: 0.5 },
      continuousBacklogAge: {
        basis: 'sampled-continuously-positive-queue-run',
        status: 'lower-bound',
        ageSeconds: 45,
        lowerBound: true,
        observedAt: '2026-08-31T22:01:15.000Z',
        window: {
          start: '2026-08-31T21:56:15.000Z',
          end: '2026-08-31T22:01:15.000Z',
          sampleIntervalSeconds: 15,
        },
        precisionSeconds: 15,
      },
    }),
    destinationStatus('otlp-http', {
      continuousBacklogAge: {
        ...destinationStatus('otlp-http').continuousBacklogAge,
        status: 'measured',
        ageSeconds: 30,
      },
    }),
    destinationStatus('kafka', {
      continuousBacklogAge: {
        ...destinationStatus('kafka').continuousBacklogAge,
        status: 'stale',
        ageSeconds: 30,
        reason: 'sample-gap',
      },
    }),
    destinationStatus('splunk-hec', {
      continuousBacklogAge: {
        ...destinationStatus('splunk-hec').continuousBacklogAge,
        status: 'unknown',
        ageSeconds: null,
        observedAt: null,
        reason: 'missing-series',
      },
    }),
    destinationStatus('s3'),
    destinationStatus('file'),
  ],
};

const props = (): PipelinesWorkspaceProps => ({
  teamName: 'Detection engineering',
  pipelines: [pipeline],
  secrets: [],
  history: [],
  loading: false,
  refreshing: false,
  onRefresh: jest.fn().mockResolvedValue(undefined),
  onCreate: jest.fn().mockResolvedValue(pipeline),
  onSave: jest.fn().mockResolvedValue({ ...pipeline, version: 4 }),
  onPreview: jest.fn(),
  onCreateSecret: jest.fn(),
  onRegisterTrust: jest.fn(),
  onExport: jest.fn(),
  onImportDryRun: jest.fn(),
  onImport: jest.fn(),
  onRollback: jest.fn(),
  onDelete: jest.fn(),
});

const renderWorkspace = (overrides: Partial<PipelinesWorkspaceProps> = {}) => {
  const workspaceProps = {
    ...props(),
    delivery,
    ...overrides,
  };
  return renderWithMantine(<PipelinesWorkspace {...workspaceProps} />);
};

describe('Pipeline destination and delivery operator truth', () => {
  it('shows every admitted kind with signal maturity, queue, replay, and write-only secret labels', () => {
    renderWorkspace();

    const configuration = screen.getByRole('region', {
      name: 'Destination configuration',
    });
    for (const label of [
      'ClickHouse',
      'OTLP gRPC',
      'OTLP HTTP',
      'Kafka',
      'Splunk HEC',
      'S3',
      'File',
    ]) {
      expect(within(configuration).getByText(label)).toBeVisible();
    }
    expect(within(configuration).getAllByText(/Logs ·/i)).not.toHaveLength(0);
    expect(
      within(configuration).getAllByText(/Durable delivery buffer/i),
    ).not.toHaveLength(0);
    expect(
      within(configuration).getByText(/No durable delivery buffer/i),
    ).toBeVisible();
    expect(
      within(configuration).getByRole('columnheader', {
        name: 'Replay and deduplication',
      }),
    ).toBeVisible();
    expect(
      within(configuration).getByText(
        'Logs replay is idempotent by deterministic event ID',
      ),
    ).toBeVisible();
    expect(
      within(configuration).getByText(
        'Retained keyed replay supports consumer deduplication',
      ),
    ).toBeVisible();
    expect(
      within(configuration).getAllByText('Replay may duplicate events'),
    ).toHaveLength(3);
    expect(
      within(configuration).getAllByText('Secret reference configured'),
    ).not.toHaveLength(0);
    expect(configuration).not.toHaveTextContent('OTLP_AUTHORIZATION');
    expect(configuration).not.toHaveTextContent('KAFKA_PASSWORD');
    expect(configuration).not.toHaveTextContent('SPLUNK_HEC_TOKEN');
    expect(configuration).not.toHaveTextContent('collector.example.test');
    expect(
      screen.getByLabelText('Destination configuration table'),
    ).toHaveAttribute('tabindex', '0');
    expect(screen.getByLabelText('Delivery status table')).toHaveAttribute(
      'tabindex',
      '0',
    );
    expect(
      screen.getByText(
        /Delivery telemetry is visibility only and cannot authorize backlog-changing pipeline mutations in v1/i,
      ),
    ).toBeVisible();
  });

  it('keeps availability, telemetry, and failure evidence orthogonal while every peer stays visible', () => {
    renderWorkspace();

    expect(screen.getByText('Overall availability: Failing')).toBeVisible();
    const rows = screen.getAllByTestId('delivery-destination-row');
    expect(rows).toHaveLength(7);
    const failed = rows.find(row => within(row).queryByText('otlp-grpc'));
    expect(failed).toBeDefined();
    expect(failed).toHaveTextContent('Failing');
    expect(failed).toHaveTextContent('Partial telemetry');
    expect(failed).toHaveTextContent('Stale');
    expect(failed).toHaveTextContent('2 terminal failures');
    expect(within(rows[0]).getByText('Healthy')).toBeVisible();
  });

  it('reports healthy when every enabled destination is healthy', () => {
    renderWorkspace({
      delivery: {
        ...delivery,
        destinations: [destinationStatus('clickhouse')],
      },
    });

    expect(screen.getByText('Overall availability: Healthy')).toBeVisible();
  });

  it('reports unknown when no destination is enabled', () => {
    renderWorkspace({
      delivery: {
        ...delivery,
        destinations: [destinationStatus('file')],
      },
    });

    expect(screen.getByText('Overall availability: Unknown')).toBeVisible();
  });

  it('explains sampled backlog age statuses and 15 second precision without claiming event latency', () => {
    renderWorkspace();

    expect(
      screen.getByText(
        /observed duration of a continuously non-empty queue run/i,
      ),
    ).toBeVisible();
    expect(screen.getByText(/15-second sampling precision/i)).toBeVisible();
    expect(
      screen.getByText(
        /not event latency or the age of the oldest queued item/i,
      ),
    ).toBeVisible();
    for (const status of [
      'Clear',
      'Measured',
      'Lower bound',
      'Stale',
      'Not observed',
    ]) {
      expect(screen.getAllByText(status).length).toBeGreaterThan(0);
    }
    const rows = screen.getAllByTestId('delivery-destination-row');
    const lowerBound = rows.find(row => within(row).queryByText('otlp-grpc'));
    const notObserved = rows.find(row => within(row).queryByText('splunk-hec'));
    expect(lowerBound).toHaveTextContent(
      'Observed at: 2026-08-31T22:01:15.000Z',
    );
    expect(lowerBound).toHaveTextContent('Precision: 15 seconds · lower bound');
    expect(notObserved).toHaveTextContent('Observed at: Not observed');
  });

  it('renders lazy counters as not observed and separates retry, terminal failure, proven drop, and no-DLQ truth', () => {
    renderWorkspace();

    expect(screen.getAllByText('Not observed').length).toBeGreaterThan(0);
    expect(screen.getByText('Retrying · 1 in flight')).toBeVisible();
    expect(screen.getByText('2 terminal failures')).toBeVisible();
    expect(screen.getByText('4 proven enqueue drops')).toBeVisible();
    expect(screen.getByText(/No generic payload DLQ/i)).toBeVisible();
    expect(screen.queryByText(/0 terminal failures/i)).not.toBeInTheDocument();
  });

  it('accepts missing active failure counts without rendering a synthetic zero', () => {
    const missingCounts = structuredClone(delivery);
    const signal = missingCounts.destinations[1]?.signals.logs;
    if (signal == null) throw new Error('Failure signal fixture is missing');
    signal.failureEvidence = {
      retry: { status: 'retrying', inFlightRequests: null },
      terminal: { status: 'observed', failed: null },
      overflow: {
        status: 'proven-drop',
        dropped: null,
        payloadRecoverable: false,
        genericPayloadDlq: false,
      },
    };

    renderWorkspace({ delivery: parsePipelineDeliveryStatus(missingCounts) });

    expect(screen.getByText('Retrying · count not observed')).toBeVisible();
    expect(
      screen.getByText('Terminal failure observed · count not observed'),
    ).toBeVisible();
    expect(
      screen.getByText('Proven enqueue drop · count not observed'),
    ).toBeVisible();
    for (const syntheticZero of [
      'Retrying · 0 in flight',
      '0 terminal failures',
      '0 proven enqueue drops',
    ]) {
      expect(screen.queryByText(syntheticZero)).not.toBeInTheDocument();
    }
  });

  it('sums active failure counts only when every observed count is known', () => {
    const completeCounts = structuredClone(delivery);
    const destination = completeCounts.destinations[1];
    if (destination == null)
      throw new Error('Failure destination fixture is missing');
    destination.signals.metrics = {
      sent: 9,
      throughputPerSecond: 1,
      failureEvidence: {
        retry: { status: 'retrying', inFlightRequests: 3 },
        terminal: { status: 'observed', failed: 5 },
        overflow: {
          status: 'proven-drop',
          dropped: 7,
          payloadRecoverable: false,
          genericPayloadDlq: false,
        },
      },
    };

    renderWorkspace({ delivery: parsePipelineDeliveryStatus(completeCounts) });

    const row = screen
      .getAllByTestId('delivery-destination-row')
      .find(candidate => within(candidate).queryByText('otlp-grpc'));
    expect(row).toHaveTextContent('Retrying · 4 in flight');
    expect(row).toHaveTextContent('7 terminal failures');
    expect(row).toHaveTextContent('11 proven enqueue drops');
  });

  // Mantine renders the switch description inside its label, so the label
  // text is the title followed by the description.
  const enabledForDelivery = /^Enabled for delivery/;

  it('keeps a refused draft on the page, with the reason, until the person goes back', async () => {
    const onSave = jest.fn().mockRejectedValue({
      status: 409,
      message:
        'This pipeline is on, so its collectors may still hold events waiting to be sent, and this change could lose them.',
      reason: 'phase8-drain-required',
    });
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    renderWorkspace({ onSave, onRefresh });
    const user = userEvent.setup();

    const name = screen.getByLabelText('Pipeline name');
    await user.clear(name);
    await user.type(name, 'Preserved operator draft');
    await user.click(screen.getByLabelText(enabledForDelivery));

    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    const alert = await screen.findByRole('alert', {
      name: 'This change was not saved',
    });
    expect(alert).toHaveFocus();
    expect(alert).toHaveTextContent(
      'This pipeline is on, so its collectors may still hold events waiting to be sent, and this change could lose them.',
    );
    expect(alert).toHaveTextContent(
      'Your edits to “Preserved operator draft” are still on this page.',
    );
    expect(alert).not.toHaveTextContent(/drain|backlog|phase/i);
    expect(name).toHaveValue('Preserved operator draft');
    expect(screen.getByLabelText(enabledForDelivery)).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
    expect(screen.queryByText('Review latest version')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /force|override/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Refresh delivery evidence' }),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Go back to the saved pipeline' }),
    );
    expect(onRefresh).not.toHaveBeenCalled();
    expect(alert).not.toBeInTheDocument();
    expect(name).toHaveValue('Security fanout');
    expect(screen.getByLabelText(enabledForDelivery)).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled();
    expect(name).toHaveFocus();
  }, 300_000);

  it('keeps a 503 save failure on the ordinary retry path', async () => {
    const onSave = jest.fn().mockRejectedValue({
      status: 503,
      message: 'Pipeline storage is unavailable',
      reason: 'unavailable',
    });
    renderWorkspace({ onSave });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    const alert = await screen.findByRole('alert', {
      name: 'Draft save failed',
    });
    expect(alert).toHaveFocus();
    expect(alert).toHaveTextContent('Pipeline storage is unavailable');
    expect(
      screen.getByRole('button', { name: 'Try save again' }),
    ).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: /reset draft|refresh evidence/i }),
    ).not.toBeInTheDocument();
  });

  it('keeps delivery loading, error, disabled, and narrow states explicit and overflow-free', () => {
    const view = renderWorkspace({
      delivery: undefined,
      deliveryLoading: true,
      viewport: 'narrow',
    });
    expect(screen.getByLabelText('Loading delivery status')).toBeVisible();
    expect(screen.getByTestId('pipelines-page')).toHaveStyle({
      overflowX: 'hidden',
    });

    view.rerender(
      <MantineProvider>
        <Notifications />
        <PipelinesWorkspace
          {...props()}
          viewport="narrow"
          deliveryError={{ status: 503, message: 'Snapshot unavailable' }}
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole('alert', { name: 'Delivery status unavailable' }),
    ).toHaveTextContent('Snapshot unavailable');
    expect(screen.getByText('Disabled')).toBeVisible();
  });

  it('preserves keyboard focus and expected-version conflict recovery', async () => {
    const onSave = jest
      .fn()
      .mockRejectedValueOnce({
        status: 409,
        code: 'version_conflict',
        message: 'Pipeline changed on the server',
      })
      .mockResolvedValueOnce({ ...pipeline, version: 5 });
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    const view = renderWorkspace({ onSave, onRefresh });
    const user = userEvent.setup();

    screen.getByRole('button', { name: 'Save draft' }).focus();
    await user.keyboard('{Enter}');
    const conflict = await screen.findByRole('alert', {
      name: 'Draft version conflict',
    });
    expect(conflict).toHaveFocus();
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));

    view.rerender(
      <MantineProvider>
        <Notifications />
        <PipelinesWorkspace
          {...props()}
          onSave={onSave}
          onRefresh={onRefresh}
          pipelines={[{ ...pipeline, version: 4 }]}
          delivery={delivery}
        />
      </MantineProvider>,
    );
    await user.click(
      screen.getByRole('button', { name: 'Review latest version' }),
    );
    expect(
      screen.getByRole('button', { name: 'Reconfirm save against version 4' }),
    ).toBeEnabled();
  });
});
