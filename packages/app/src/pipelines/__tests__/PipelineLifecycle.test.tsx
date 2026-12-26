import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelineLakePanel from '@/pipelines/PipelineLakePanel';

const operation = {
  id: '507f1f77bcf86cd799439090',
  pipelineId: '507f1f77bcf86cd799439011',
  state: 'quiescing' as const,
  active: true,
  originalDeadline: '2026-09-04T03:00:00.000Z',
  denominator: {
    members: [
      { gatewayId: 'gateway-a', incarnation: 'gateway-run-a' },
      { gatewayId: 'gateway-b', incarnation: 'gateway-run-b' },
    ],
    receipts: [
      {
        gatewayId: 'gateway-a',
        incarnation: 'gateway-run-a',
        fenceEpoch: 17,
        priorRevision: 4,
        lastOldSequence: 91,
      },
    ],
    retention: { effectiveMs: 86_400_000, safetyMarginMs: 3_600_000 },
  },
};

const lake = {
  status: 'healthy' as const,
  healthy: true,
  freshness: 'fresh' as const,
  counts: {
    accepted: 12,
    committed: 12,
    rejected: 0,
    replayed: 2,
    restored: 0,
  },
  policy: { version: 'policy-3', state: 'active' as const },
  compaction: { state: 'idle' as const },
  divergence: [],
  actions: [],
  observationPrecisionMs: 1_000,
};

describe('Pipeline durable delivery and archive status', () => {
  afterEach(cleanup);

  it('shows distinct loading, error, stale and partial states without claiming success', () => {
    const empty = renderWithMantine(<PipelineLakePanel />);
    expect(screen.getByText('No status has been reported yet.')).toBeVisible();
    empty.unmount();

    const loading = renderWithMantine(<PipelineLakePanel loading />);
    expect(screen.getByLabelText('Loading delivery protection')).toBeVisible();
    loading.unmount();

    const failed = renderWithMantine(
      <PipelineLakePanel error={{ message: 'Status cannot be checked' }} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Status cannot be checked',
    );
    failed.unmount();

    const stale = renderWithMantine(
      <PipelineLakePanel
        lake={{ ...lake, status: 'stale', healthy: false, freshness: 'stale' }}
      />,
    );
    expect(screen.getByText('Last check is out of date')).toBeVisible();
    expect(screen.queryByText('Protected and current')).not.toBeInTheDocument();
    stale.unmount();

    renderWithMantine(
      <PipelineLakePanel
        lake={{ ...lake, status: 'partial', healthy: false }}
      />,
    );
    expect(screen.getByText('Some checks are unavailable')).toBeVisible();
    expect(screen.queryByText('Protected and current')).not.toBeInTheDocument();
  });

  it('shows the frozen members before sequence receipts and keeps missing members pending', () => {
    renderWithMantine(<PipelineLakePanel operation={operation} lake={lake} />);

    expect(screen.getByText('Preserving current delivery')).toBeVisible();
    expect(screen.getByText('gateway-a')).toBeVisible();
    expect(screen.getByText('Gateway run gateway-run-a')).toBeVisible();
    expect(screen.getByText('Saved through item 91')).toBeVisible();
    expect(screen.getByText('Change guard 17')).toBeVisible();
    expect(screen.getByText('Prior version 4')).toBeVisible();
    expect(screen.getByText('gateway-b')).toBeVisible();
    expect(screen.getByText('Waiting for a durable receipt')).toBeVisible();
    expect(screen.getByText('Original deadline')).toBeVisible();
    expect(screen.getByText('Recovery window: 24 hours')).toBeVisible();
  });

  it('uses plain language, wraps long member names and cancels from the keyboard', async () => {
    const onCancel = jest.fn().mockResolvedValue(undefined);
    const longGateway = `gateway-${'very-long-name-'.repeat(7)}`;
    const view = renderWithMantine(
      <PipelineLakePanel
        narrow
        operation={{
          ...operation,
          denominator: {
            ...operation.denominator,
            members: [
              { gatewayId: longGateway, incarnation: 'gateway-run-long' },
            ],
            receipts: [],
          },
        }}
        lake={lake}
        onCancel={onCancel}
      />,
    );
    expect(view.getByTestId('pipeline-lake-panel')).toHaveAttribute(
      'data-layout',
      'narrow',
    );
    expect(screen.getByText(longGateway)).toHaveStyle({
      overflowWrap: 'anywhere',
    });
    const cancel = screen.getByRole('button', { name: 'Cancel this change' });
    cancel.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(onCancel).toHaveBeenCalledWith(operation.id);

    expect(view.container.textContent).not.toMatch(
      /\b(?:epoch|watermark|fence|incarnation|quorum|CAS|OCB|OpAMP|WAL|DLQ|OTLP|HEC|Iceberg|Parquet|Kafka|ClickHouse|sink|source|pipeline|collector|telemetry)\b/iu,
    );
  });

  it('explains bounded lost-gateway recovery without hiding the frozen member', () => {
    renderWithMantine(
      <PipelineLakePanel
        operation={{
          ...operation,
          state: 'applying',
          denominator: {
            ...operation.denominator,
            lostMembers: [
              {
                member: {
                  gatewayId: 'gateway-b',
                  incarnation: 'gateway-run-b',
                },
                disposition: 'recovered_and_retired',
                reason: 'The retired gateway was recovered from saved data',
                source: { kind: 'archive', count: 34 },
                sinks: [{ sink: 'primary', accepted: 34, rejected: 0 }],
              },
            ],
          },
        }}
      />,
    );

    expect(screen.getByText('gateway-b')).toBeVisible();
    expect(screen.getByText('Recovered and safely retired')).toBeVisible();
    expect(screen.getByText('Recovered 34 saved items')).toBeVisible();
    expect(
      screen.getByText('Every required destination accepted the recovery'),
    ).toBeVisible();
  });
});
