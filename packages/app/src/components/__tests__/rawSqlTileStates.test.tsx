import React from 'react';
import { RawSqlChartConfig } from '@hyperdx/common-utils/dist/types';
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';

import { getClickhouseClient, useClickhouseClient } from '@/clickhouse';
import { DBBarChart } from '@/components/DBBarChart';
import DBNumberChart from '@/components/DBNumberChart';
import { DBPieChart } from '@/components/DBPieChart';
import DBTableChart from '@/components/DBTableChart';
import { DBTimeChart } from '@/components/DBTimeChart';

import '@/setupTests';

// These tests use the real query hooks. Only the network edge is replaced, so
// a tile is seen in the same waiting states as on a dashboard.
jest.mock('next/router', () => ({ useRouter: jest.fn(() => ({})) }));
jest.mock('@/clickhouse', () => ({
  useClickhouseClient: jest.fn(),
  getClickhouseClient: jest.fn(),
}));
jest.mock('@/hooks/useMetadata', () => ({
  useMetadataWithSettings: jest.fn(() => ({
    getSetting: async () => undefined,
  })),
}));
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useMe: () => ({ data: { team: {} }, isLoading: false }) },
}));

const config = {
  configType: 'sql',
  displayType: 'number',
  sqlTemplate: 'SELECT 0 AS value',
  connection: 'connection',
  dateRange: [new Date('2026-01-01'), new Date('2026-01-02')],
} as RawSqlChartConfig & { dateRange: [Date, Date] };

describe.each([
  ['number', DBNumberChart],
  ['table', DBTableChart],
  ['pie', DBPieChart],
  ['bar', DBBarChart],
  ['line', DBTimeChart],
] as const)('raw SQL %s tile without an answer yet', (_name, Chart) => {
  const query = jest.fn();
  let client: QueryClient;

  const renderTile = (enabled = true) =>
    renderWithMantine(
      <QueryClientProvider client={client}>
        <Chart config={config} enabled={enabled} />
      </QueryClientProvider>,
    );

  const tileQuery = () =>
    client
      .getQueryCache()
      .getAll()
      .find(q => JSON.stringify(q.queryKey).includes(config.sqlTemplate));

  // The query library tells React about a change on a later timer tick.
  const settle = () => act(() => new Promise(done => setTimeout(done, 50)));

  const expectWaiting = () => {
    expect(screen.queryByText('N/A')).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByTestId('chart-waiting-state')).toHaveTextContent(
      'Waiting to load data...',
    );
  };

  beforeEach(() => {
    query.mockReset();
    client = new QueryClient();
    jest
      .mocked(useClickhouseClient)
      .mockReturnValue({ queryChartConfig: query } as unknown as ReturnType<
        typeof useClickhouseClient
      >);
    jest
      .mocked(getClickhouseClient)
      .mockReturnValue({ query } as unknown as ReturnType<
        typeof getClickhouseClient
      >);
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    client.clear();
  });

  it('says it is waiting when its query has not been allowed to start', () => {
    renderTile(false);
    expect(query).not.toHaveBeenCalled();
    expectWaiting();
  });

  it('says it is waiting after its query was cancelled', async () => {
    query.mockReturnValue(new Promise(() => undefined));
    renderTile();
    await waitFor(() => expect(query).toHaveBeenCalled());
    await settle();
    await act(() => client.cancelQueries({ queryKey: tileQuery()?.queryKey }));
    await settle();
    expect(tileQuery()?.state).toMatchObject({
      status: 'pending',
      fetchStatus: 'idle',
    });
    expectWaiting();
  });

  it('says it is waiting while a retry is held in a background tab', async () => {
    focusManager.setFocused(false);
    query.mockRejectedValue(new Error('connection reset'));
    renderTile();
    await waitFor(() => expect(tileQuery()?.state.fetchStatus).toBe('paused'), {
      timeout: 4000,
    });
    await settle();
    expectWaiting();
  });
});
