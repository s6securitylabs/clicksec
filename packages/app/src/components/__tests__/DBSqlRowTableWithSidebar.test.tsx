import type { BuilderChartConfigWithDateRange } from '@hyperdx/common-utils/dist/types';
import { render, screen } from '@testing-library/react';

import DBSqlRowTableWithSidebar from '@/components/DBSqlRowTableWithSidebar';

jest.mock('nuqs', () => ({
  ...jest.requireActual('nuqs'),
  useQueryState: () => [null, jest.fn()],
}));

jest.mock('@/source', () => ({
  useSource: () => ({ data: undefined }),
}));

jest.mock('@/utils', () => ({
  useLocalStorage: jest.fn(),
}));

jest.mock('@/TabBar', () => ({
  __esModule: true,
  default: () => null,
}));

// Stub the heavy descendants; test the wrapper's query identity and ownership.
jest.mock('../DBRowTable', () => ({
  DBSqlRowTable: ({
    queryKeyPrefix,
    isLive,
    reconnectExternallyOwned,
  }: {
    queryKeyPrefix: string;
    isLive: boolean;
    reconnectExternallyOwned: boolean;
  }) => (
    <>
      <div data-testid="query-key-prefix">{queryKeyPrefix}</div>
      <div data-testid="is-live">{String(isLive)}</div>
      <div data-testid="reconnect-externally-owned">
        {String(reconnectExternallyOwned)}
      </div>
    </>
  ),
}));

jest.mock('../DBRowSidePanel', () => ({
  __esModule: true,
  default: () => null,
  RowSidePanelContext: jest.requireActual('react').createContext({}),
}));

jest.mock('../DBRowDataPanel', () => ({
  RowDataPanel: () => null,
  useRowData: jest.fn(),
}));

jest.mock('../DBRowOverviewPanel', () => ({
  RowOverviewPanel: () => null,
}));

jest.mock('../DBRowSidePanelErrorState', () => ({
  DBRowSidePanelErrorState: () => null,
}));

const config: BuilderChartConfigWithDateRange = {
  dateRange: [
    new Date('2026-10-08T11:45:00Z'),
    new Date('2026-10-08T12:00:00Z'),
  ],
  from: { databaseName: 'test', tableName: 'logs' },
  timestampValueExpression: 'timestamp',
  connection: 'test-connection',
  select: '*',
  where: '',
};

describe('DBSqlRowTableWithSidebar reconnect ownership', () => {
  it('leaves reconnect with the row query by default, even for live dashboard rows', () => {
    render(<DBSqlRowTableWithSidebar sourceId="log-source" config={config} />);

    expect(screen.getByTestId('is-live')).toHaveTextContent('true');
    expect(screen.getByTestId('reconnect-externally-owned')).toHaveTextContent(
      'false',
    );
  });

  it('forwards the live Search reconnect opt-in and releases it when paused', () => {
    const { rerender } = render(
      <DBSqlRowTableWithSidebar
        sourceId="log-source"
        config={config}
        isLive
        reconnectExternallyOwned
      />,
    );

    expect(screen.getByTestId('is-live')).toHaveTextContent('true');
    expect(screen.getByTestId('reconnect-externally-owned')).toHaveTextContent(
      'true',
    );

    rerender(
      <DBSqlRowTableWithSidebar
        sourceId="log-source"
        config={config}
        isLive={false}
        reconnectExternallyOwned={false}
      />,
    );
    expect(screen.getByTestId('is-live')).toHaveTextContent('false');
    expect(screen.getByTestId('reconnect-externally-owned')).toHaveTextContent(
      'false',
    );
  });
});

describe('DBSqlRowTableWithSidebar query identity', () => {
  it('passes a caller-supplied query key prefix to the row table', () => {
    render(
      <DBSqlRowTableWithSidebar
        sourceId="log-source"
        config={config}
        queryKeyPrefix="search-live-results"
      />,
    );

    expect(screen.getByTestId('query-key-prefix')).toHaveTextContent(
      'search-live-results',
    );
  });

  it('keeps the existing default prefix when the caller does not provide one', () => {
    render(<DBSqlRowTableWithSidebar sourceId="log-source" config={config} />);

    expect(screen.getByTestId('query-key-prefix')).toHaveTextContent(
      'dbSqlRowTable',
    );
  });

  it('propagates prefix changes without retaining the previous query identity', () => {
    const { rerender } = render(
      <DBSqlRowTableWithSidebar
        sourceId="log-source"
        config={config}
        queryKeyPrefix="first-search"
      />,
    );

    rerender(
      <DBSqlRowTableWithSidebar
        sourceId="log-source"
        config={config}
        queryKeyPrefix="second-search"
      />,
    );
    expect(screen.getByTestId('query-key-prefix')).toHaveTextContent(
      'second-search',
    );

    rerender(
      <DBSqlRowTableWithSidebar sourceId="log-source" config={config} />,
    );
    expect(screen.getByTestId('query-key-prefix')).toHaveTextContent(
      'dbSqlRowTable',
    );
  });
});
