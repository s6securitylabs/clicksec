import {
  SourceKind,
  type TMetricSource,
} from '@hyperdx/common-utils/dist/types';
import { screen } from '@testing-library/react';

import FleetRoute from '@/../pages/fleet';
import FleetHealthRoute from '@/../pages/fleet/health';
import {
  buildFleetHealthChartConfigs,
  fleetHealthMetricSeries,
} from '@/fleet/FleetHealthCharts';
import FleetHealthOverview from '@/fleet/FleetHealthOverview';
import { fleetTopologyLabel, getFleetHealthTruth } from '@/fleet/fleetState';
import type { FleetSummary } from '@/fleet/types';

describe('Fleet health state contract', () => {
  it('exposes exactly the two approved route components', () => {
    expect(FleetRoute).toBeDefined();
    expect(FleetHealthRoute).toBeDefined();
  });

  const summary = {
    status: 'degraded',
    asOf: '2026-08-29T00:00:00.000Z',
    totalAgents: 3,
    drift: { 'in-sync': 1, converging: 0, drifted: 1, unknown: 1 },
    rollout: {
      pending: 0,
      offered: 0,
      applying: 0,
      applied: 1,
      failed: 1,
      stale: 1,
    },
    remoteConfigStatuses: {
      UNSET: 0,
      APPLIED: 1,
      APPLYING: 0,
      FAILED: 1,
      unknown: 1,
    },
    freshness: { fresh: 2, stale: 1 },
    configVersions: { '2': 1, unknown: 2 },
    agentVersions: { '0.167.0': 1, unknown: 2 },
    topology: { status: 'configured', roles: { edge: 2, gateway: 1 } },
    continuousBacklogAge: {
      basis: 'sampled-continuously-positive-queue-run',
      status: 'measured',
      ageSeconds: 30,
      lowerBound: false,
      observedAt: '2026-08-29T11:59:45.000Z',
      window: {
        start: '2026-08-29T11:55:00.000Z',
        end: '2026-08-29T12:00:00.000Z',
        sampleIntervalSeconds: 15,
      },
      precisionSeconds: 15,
    },
    deliveryTelemetry: { status: 'complete', unknown: false },
  } satisfies FleetSummary;

  it('never promotes failed, stale, partial, or unknown evidence to healthy', () => {
    expect(getFleetHealthTruth(summary)).toEqual({
      total: 3,
      healthyTargeted: null,
      driftedOrUnknown: 2,
      stale: 1,
      failed: 1,
      healthy: false,
    });
  });

  it('labels topology as configured rather than measured connectivity', () => {
    expect(fleetTopologyLabel).toBe('Configured, not measured');
  });

  it('builds existing chart configs from real collector self-telemetry', () => {
    expect(
      fleetHealthMetricSeries.throughput.map(series => series.field),
    ).toEqual([
      'otelcol_receiver_accepted_log_records - Sum',
      'otelcol_receiver_accepted_metric_points - Sum',
      'otelcol_receiver_accepted_spans - Sum',
      'otelcol_exporter_sent_log_records - Sum',
      'otelcol_exporter_sent_metric_points - Sum',
      'otelcol_exporter_sent_spans - Sum',
    ]);
    expect(fleetHealthMetricSeries.errors.map(series => series.field)).toEqual([
      'otelcol_exporter_send_failed_log_records - Sum',
      'otelcol_exporter_send_failed_metric_points - Sum',
      'otelcol_exporter_send_failed_spans - Sum',
    ]);
    expect(fleetHealthMetricSeries.queue.map(series => series.field)).toEqual([
      'otelcol_exporter_queue_size - Gauge',
      'otelcol_exporter_queue_capacity - Gauge',
    ]);
    expect(
      Object.values(fleetHealthMetricSeries)
        .flat()
        .every(series => series.groupBy.includes('service.instance.id')),
    ).toBe(true);

    const source: TMetricSource = {
      id: 'metric-source',
      name: 'Metric source',
      kind: SourceKind.Metric,
      connection: 'connection',
      from: { databaseName: 'otel_metrics', tableName: '' },
      resourceAttributesExpression: 'ResourceAttributes',
      timestampValueExpression: 'TimeUnix',
      serviceNameExpression: 'ServiceName',
      metricTables: {
        gauge: 'metrics_gauge',
        histogram: 'metrics_histogram',
        sum: 'metrics_sum',
        summary: 'metrics_summary',
        'exponential histogram': 'metrics_exponential_histogram',
      },
    };
    const configs = buildFleetHealthChartConfigs(source, [
      new Date('2026-08-29T11:00:00.000Z'),
      new Date('2026-08-29T12:00:00.000Z'),
    ]);
    expect(configs.queue.groupBy).toContain(
      "ResourceAttributes['service.instance.id']",
    );
    expect(configs.throughput.fillNulls).toBe(false);
    expect(configs.errors.fillNulls).toBe(false);
    expect(configs.queue.fillNulls).toBe(false);
  });

  it('renders measured sampled backlog age without an event-latency claim', () => {
    renderWithMantine(<FleetHealthOverview summary={summary} />);
    expect(screen.getByText('Healthy agents')).toBeInTheDocument();

    expect(screen.getByText('Not reported')).toBeVisible();
    expect(screen.getByText('Configured, not measured')).toBeVisible();
    expect(screen.getByText('30 seconds', { exact: false })).toBeVisible();
    expect(screen.getByText(/15-second sampling precision/i)).toBeVisible();
    expect(
      screen.getByText('Observed at: 2026-08-29T11:59:45.000Z'),
    ).toBeVisible();
    expect(
      screen.getByText(
        /not event latency or the age of the oldest queued item/i,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Delivery telemetry is visibility only and cannot authorize backlog-changing pipeline mutations in v1/i,
      ),
    ).toBeVisible();
    expect(screen.getByText('Data unavailable')).toBeVisible();
    expect(screen.queryByText(/1 healthy/i)).not.toBeInTheDocument();
  });

  it.each([
    ['clear', 0, 'Clear'],
    ['measured', 30, '30 seconds'],
    ['lower-bound', 45, 'At least 45 seconds'],
    ['stale', 30, 'Stale · last measured 30 seconds'],
    ['unknown', null, 'Not observed'],
  ] as const)(
    'renders %s fleet backlog evidence truthfully',
    (status, ageSeconds, expected) => {
      renderWithMantine(
        <FleetHealthOverview
          summary={{
            ...summary,
            continuousBacklogAge: {
              ...summary.continuousBacklogAge,
              status,
              ageSeconds,
              lowerBound: status === 'lower-bound',
              ...(status === 'unknown'
                ? { observedAt: null, reason: 'missing-series' as const }
                : {}),
            },
          }}
        />,
      );

      if (status === 'unknown') {
        expect(screen.getByText(expected, { exact: true })).toBeVisible();
        expect(screen.getByText('Observed at: Not observed')).toBeVisible();
      } else {
        expect(screen.getByText(expected, { exact: false })).toBeVisible();
      }
    },
  );

  it('does not let incomplete delivery telemetry erase a known worst backlog age', () => {
    renderWithMantine(
      <FleetHealthOverview
        summary={{
          ...summary,
          deliveryTelemetry: { status: 'partial', unknown: true },
          continuousBacklogAge: {
            ...summary.continuousBacklogAge,
            status: 'lower-bound',
            ageSeconds: 45,
            lowerBound: true,
          },
        }}
      />,
    );

    expect(
      screen.getByText('At least 45 seconds', { exact: false }),
    ).toBeVisible();
    expect(screen.getByText(/Partial delivery telemetry/i)).toBeVisible();
    expect(screen.queryByText(/healthy delivery/i)).not.toBeInTheDocument();
  });

  it('keeps summary request errors distinct from zero agents', () => {
    renderWithMantine(
      <FleetHealthOverview summaryError="Summary request failed" />,
    );

    expect(screen.getByText('Fleet health data unavailable')).toBeVisible();
    expect(screen.getByText('Summary request failed')).toBeVisible();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });
});
