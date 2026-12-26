import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelineArchiveWorkspace from '@/pipelines/PipelineArchiveWorkspace';

const manifest = {
  manifestId: 'manifest-1',
  manifestHash: 'a'.repeat(64),
  signal: 'metrics',
  table: 'otel_metrics_histogram',
  rowCount: 2,
  totalBytes: 4096,
  schemaHash: 'b'.repeat(64),
  identityVersion: 'clicksec.archive-point.v1',
  identityHash: 'c'.repeat(64),
  sourceRange: {
    start: '2020-01-01T00:00:00.000Z',
    end: '2020-01-02T00:00:00.000Z',
  },
  createdAt: '2026-10-06T00:00:00.000Z',
};
const callbacks = {
  onExport: jest.fn(async () => undefined),
  onQuery: jest.fn(async () => ({
    status: 'available',
    totalRows: 2,
    rows: [
      {
        event_id: 'event-a',
        archive_signal: 'metrics',
        BucketCounts: ['1', '9007199254740993'],
      },
    ],
  })),
  onRestore: jest.fn(async () => undefined),
  onRefresh: jest.fn(async () => undefined),
};
describe('archive operator workspace', () => {
  beforeEach(() => jest.clearAllMocks());
  it('explains its hot-ingestion dependency and refuses unsupported deployment actions', () => {
    renderWithMantine(
      <PipelineArchiveWorkspace
        {...callbacks}
        data={{
          profile: 'small',
          dependency: 'clickhouse-required',
          exportAvailable: false,
          restoreAvailable: false,
          operatorAllowed: true,
          manifests: [],
        }}
      />,
    );
    expect(
      screen.getByText(/depends on successful ClickHouse ingestion/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Export archive' }),
    ).toBeDisabled();
    expect(
      screen.getByText(/Archive export is not configured/),
    ).toBeInTheDocument();
  });
  it('queries a pinned manifest and restores its signal without asking for internal hashes', async () => {
    renderWithMantine(
      <PipelineArchiveWorkspace
        {...callbacks}
        data={{
          profile: 'small',
          dependency: 'clickhouse-required',
          exportAvailable: true,
          restoreAvailable: true,
          operatorAllowed: true,
          manifests: [manifest],
        }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Read archive' }));
    expect(callbacks.onQuery).toHaveBeenCalledWith('manifest-1');
    expect(await screen.findByText(/9007199254740993/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Restore archive' }),
    );
    expect(callbacks.onRestore).toHaveBeenCalledWith('manifest-1');
  });
  it('keeps failed reads visible with a recovery action and does not show success', async () => {
    renderWithMantine(
      <PipelineArchiveWorkspace
        {...callbacks}
        onQuery={async () => {
          throw new Error('Archive temporarily unavailable');
        }}
        data={{
          profile: 'small',
          dependency: 'clickhouse-required',
          exportAvailable: true,
          restoreAvailable: true,
          operatorAllowed: true,
          manifests: [manifest],
        }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Read archive' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Archive temporarily unavailable',
    );
    expect(screen.getByRole('button', { name: 'Read archive' })).toBeEnabled();
  });
});
