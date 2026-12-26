import React, { act } from 'react';
import { ClickHouseQueryError } from '@hyperdx/common-utils/dist/clickhouse';
import { ChartConfigWithDateRange } from '@hyperdx/common-utils/dist/types';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  UseQueryResult,
} from '@tanstack/react-query';
import { render, renderHook, waitFor } from '@testing-library/react';

import { QUERY_WAIT_SECONDS } from '@/defaults';
import useOffsetPaginatedQuery from '@/hooks/useOffsetPaginatedQuery';
import { isTransientQueryError } from '@/utils/isTransientQueryError';

const mockQueryTimeout = { seconds: 30 };

// Mock the API module
jest.mock('@/api', () => ({
  useMe: () => ({
    data: {
      team: {
        queryTimeout: mockQueryTimeout.seconds,
      },
    },
  }),
}));

// Mock the clickhouse client
jest.mock('@hyperdx/app/src/clickhouse', () => ({
  getClickhouseClient: jest.fn(),
}));

// Mock the metadata module
jest.mock('@hyperdx/app/src/metadata', () => ({
  getMetadata: jest.fn(),
}));

// Mock useMetadataWithSettings
jest.mock('@/hooks/useMetadata', () => ({
  useMetadataWithSettings: jest.fn(),
}));

// Mock useSource
jest.mock('@/source', () => ({
  useSource: jest.fn().mockReturnValue({
    data: undefined,
    isLoading: false,
  }),
}));

// Mock the useMVOptimizationExplanation hook
jest.mock('@/hooks/useMVOptimizationExplanation', () => ({
  useMVOptimizationExplanation: jest.fn().mockReturnValue({
    data: undefined,
    isLoading: false,
    isPlaceholderData: false,
  }),
}));

// Mock the renderChartConfig function
jest.mock('@hyperdx/common-utils/dist/core/renderChartConfig', () => ({
  renderChartConfig: jest.fn(),
}));

// Import mocked modules after jest.mock calls
import { getClickhouseClient } from '@hyperdx/app/src/clickhouse';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { isBuilderChartConfig } from '@hyperdx/common-utils/dist/guards';

import { useMetadataWithSettings } from '@/hooks/useMetadata';
import {
  MVOptimizationExplanationResult,
  useMVOptimizationExplanation,
} from '@/hooks/useMVOptimizationExplanation';

// Create a mock ChartConfig based on the Zod schema
const createMockChartConfig = (
  overrides: Partial<ChartConfigWithDateRange> = {},
): ChartConfigWithDateRange =>
  ({
    timestampValueExpression: 'Timestamp',
    connection: 'foo',
    from: {
      databaseName: 'telemetry',
      tableName: 'traces',
    },
    dateRange: [
      new Date('2024-01-01T00:00:00Z'),
      new Date('2024-01-02T00:00:00Z'),
    ] as [Date, Date],
    limit: {
      limit: 100,
      offset: 0,
    },
    orderBy: 'Timestamp DESC',
    ...overrides,
  }) as ChartConfigWithDateRange;

function successfulOptimizationResult(
  data: MVOptimizationExplanationResult,
): Extract<
  UseQueryResult<MVOptimizationExplanationResult>,
  { status: 'success' }
> {
  const result: Extract<
    UseQueryResult<MVOptimizationExplanationResult>,
    { status: 'success' }
  > = {
    data,
    error: null,
    status: 'success',
    fetchStatus: 'idle',
    dataUpdatedAt: 0,
    errorUpdatedAt: 0,
    errorUpdateCount: 0,
    failureCount: 0,
    failureReason: null,
    isError: false,
    isFetched: true,
    isFetchedAfterMount: true,
    isFetching: false,
    isInitialLoading: false,
    isLoading: false,
    isLoadingError: false,
    isPaused: false,
    isPending: false,
    isPlaceholderData: false,
    isRefetchError: false,
    isRefetching: false,
    isStale: false,
    isSuccess: true,
    refetch: async () => result,
  };
  return result;
}

function loadingOptimizationResult(): UseQueryResult<MVOptimizationExplanationResult> {
  return {
    ...successfulOptimizationResult({ explanations: [] }),
    data: undefined,
    status: 'pending',
    fetchStatus: 'fetching',
    isFetched: false,
    isFetchedAfterMount: false,
    isFetching: true,
    isInitialLoading: true,
    isLoading: true,
    isPending: true,
    isSuccess: false,
  };
}

describe('useOffsetPaginatedQuery', () => {
  // Increase timeout for complex async operations
  jest.setTimeout(15000);

  let queryClient: QueryClient;
  let wrapper: React.ComponentType<{ children: any }>;
  let mockClickhouseClient: any;
  let mockStream: any;
  let mockReader: any;
  let mockMetadata: { getSetting: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    // Clearing calls does not remove the optimized config or queued returns.
    jest
      .mocked(useMVOptimizationExplanation)
      .mockReset()
      .mockReturnValue(successfulOptimizationResult({ explanations: [] }));
    jest.mocked(renderChartConfig).mockReset();
    jest.mocked(useMetadataWithSettings).mockReset();
    mockQueryTimeout.seconds = 30;

    // Create a new QueryClient for each test
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });

    // Create a wrapper component with QueryClientProvider
    wrapper = ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    // Mock the clickhouse client
    mockReader = {
      read: jest.fn(),
    };

    mockStream = {
      getReader: jest.fn(() => mockReader),
    };

    mockClickhouseClient = {
      query: jest.fn(() => Promise.resolve({ stream: () => mockStream })),
    };

    // Reset and set up the mock to return a fresh client each time
    (
      getClickhouseClient as jest.MockedFunction<typeof getClickhouseClient>
    ).mockReset();
    (
      getClickhouseClient as jest.MockedFunction<typeof getClickhouseClient>
    ).mockReturnValue(mockClickhouseClient);

    // Mock renderChartConfig
    (
      renderChartConfig as jest.MockedFunction<typeof renderChartConfig>
    ).mockResolvedValue({
      sql: 'SELECT * FROM traces',
      params: {},
    });

    // Mock metadata with getSetting returning null by default
    mockMetadata = {
      getSetting: jest.fn().mockResolvedValue(null),
    };
    jest.mocked(useMetadataWithSettings).mockReturnValue(mockMetadata as any);
  });

  afterEach(() => {
    queryClient.clear();
  });

  it('shares one reconnect request across concurrent observers of the same query', async () => {
    const config = createMockChartConfig({ orderBy: 'Duration DESC' });
    const signals: AbortSignal[] = [];
    mockClickhouseClient.query.mockImplementation(
      async ({ abort_signal }: { abort_signal: AbortSignal }) => {
        signals.push(abort_signal);
        let read = false;
        return {
          stream: () => ({
            getReader: () => ({
              read: async () => {
                if (read) return { done: true };
                read = true;
                return {
                  done: false,
                  value: [
                    { json: () => ['message'] },
                    { json: () => ['String'] },
                    { json: () => ['shared event'] },
                  ],
                };
              },
            }),
          }),
        };
      },
    );
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const refresh = jest.spyOn(queryClient, 'fetchInfiniteQuery');
    const first = renderHook(() => useOffsetPaginatedQuery(config), {
      wrapper,
    });
    const second = renderHook(() => useOffsetPaginatedQuery(config), {
      wrapper,
    });
    try {
      await waitFor(() =>
        expect(second.result.current.data?.data).toEqual([
          { message: 'shared event' },
        ]),
      );
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
      expect(queryClient.getQueryCache().getAll()[0].getObserversCount()).toBe(
        2,
      );
      const count = mockClickhouseClient.query.mock.calls.length;
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(first.result.current.isFetching).toBe(false));
      await waitFor(() =>
        expect(mockClickhouseClient.query.mock.calls.length).toBe(count + 1),
      );
      expect(signals.slice(count).every(signal => !signal.aborted)).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      first.unmount();
      const afterTransfer = mockClickhouseClient.query.mock.calls.length;
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(() =>
        expect(mockClickhouseClient.query.mock.calls.length).toBe(
          afterTransfer + 1,
        ),
      );
      await waitFor(() => expect(second.result.current.isFetching).toBe(false));
    } finally {
      refresh.mockRestore();
      first.unmount();
      second.unmount();
      onlineManager.setOnline(previousOnline);
    }
  });

  it('revalidates the failed refetch before continuing and accounts for every unread identity', async () => {
    const config = createMockChartConfig({
      select: 'message',
      orderBy: 'Duration DESC',
      limit: { limit: 1 },
    });
    const original = Array.from({ length: 12 }, (_, i) => `original-${i}`);
    let rows = [...original];
    let fail = false;
    const offsets: number[] = [];
    jest.mocked(renderChartConfig).mockImplementation(async rendered => {
      if (!isBuilderChartConfig(rendered)) throw new Error('Builder required');
      return {
        sql: `SELECT offset ${rendered.limit?.offset ?? 0}`,
        params: {},
      };
    });
    mockClickhouseClient.query.mockImplementation(
      async ({ query }: { query: string }) => {
        const offset = Number(query.split(' ').at(-1));
        offsets.push(offset);
        if (fail)
          throw Object.assign(new Error('Temporary upstream error'), {
            status: 502,
          });
        let read = false;
        return {
          stream: () => ({
            getReader: () => ({
              read: async () => {
                if (read) return { done: true };
                read = true;
                return {
                  done: false,
                  value: [
                    { json: () => ['message'] },
                    { json: () => ['String'] },
                    ...rows
                      .slice(offset, offset + 1)
                      .map(message => ({ json: () => [message] })),
                  ],
                };
              },
            }),
          }),
        };
      },
    );
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const mounted = renderHook(
      () => useOffsetPaginatedQuery(config, { isLive: true }),
      { wrapper },
    );
    try {
      await waitFor(() =>
        expect(mounted.result.current.isFetching).toBe(false),
      );
      for (let i = 0; i < 7; i++)
        await act(async () => {
          await mounted.result.current.fetchNextPage();
        });
      const query = queryClient.getQueryCache().getAll()[0];
      const before = query.state.data;
      expect(mounted.result.current.data?.data.map(row => row.message)).toEqual(
        original.slice(3, 8),
      );
      rows = [
        'fresh-match',
        'physical-duplicate',
        'physical-duplicate',
        ...original,
      ];
      fail = true;
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(
        () =>
          expect(
            mounted.result.current.isError &&
              !mounted.result.current.isFetching,
          ).toBe(true),
        { timeout: 5000 },
      );
      expect(query.state.data).toEqual(before);
      const retryStart = offsets.length;
      await act(async () => {
        await mounted.result.current.fetchNextPage();
      });
      expect(query.state.data).toEqual(before);
      expect(offsets.slice(retryStart).every(offset => offset === 0)).toBe(
        true,
      );
      fail = false;
      const recoveryStart = offsets.length;
      await act(async () => {
        await mounted.result.current.fetchNextPage();
      });
      expect(offsets[recoveryStart]).toBe(0);
      const completed = mounted.result.current.data!.data.map(
        row => row.message,
      );
      while (mounted.result.current.hasNextPage) {
        await act(async () => {
          await mounted.result.current.fetchNextPage();
        });
        const current = query.state.data as {
          pages: { data: { message: string }[] }[];
        };
        completed.push(...current.pages.at(-1)!.data.map(row => row.message));
      }
      // One completed recovery window, followed by each newly completed page.
      expect(completed).toEqual(rows.slice(1));
      expect(completed.filter(id => id === 'physical-duplicate')).toHaveLength(
        2,
      );
      expect(completed.filter(id => original.slice(8).includes(id))).toEqual(
        original.slice(8),
      );
    } finally {
      mounted.unmount();
      onlineManager.setOnline(previousOnline);
    }
  });

  it.each(['disable first', 'unmount first', 'dispose all'] as const)(
    'resolves shared reconnect cancellation against current eligible owners (%s)',
    async transition => {
      const config = createMockChartConfig({ orderBy: 'Duration DESC' });
      mockClickhouseClient.query.mockImplementation(async () => {
        let read = false;
        return {
          stream: () => ({
            getReader: () => ({
              read: async () => {
                if (read) return { done: true };
                read = true;
                return {
                  done: false,
                  value: [
                    { json: () => ['message'] },
                    { json: () => ['String'] },
                    { json: () => ['shared'] },
                  ],
                };
              },
            }),
          }),
        };
      });
      const previousOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const first = renderHook(
        ({ enabled }) => useOffsetPaginatedQuery(config, { enabled }),
        { wrapper, initialProps: { enabled: true } },
      );
      const second = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });
      const external = renderHook(
        () =>
          useOffsetPaginatedQuery(config, { reconnectExternallyOwned: true }),
        { wrapper },
      );
      let release!: () => void;
      const pending = new Promise<void>(resolve => {
        release = resolve;
      });
      const original = queryClient.cancelQueries.bind(queryClient);
      const cancel = jest
        .spyOn(queryClient, 'cancelQueries')
        .mockImplementationOnce((filter, options) =>
          original(filter, options).then(() => pending),
        );
      const refresh = jest.spyOn(queryClient, 'fetchInfiniteQuery');
      try {
        await waitFor(() =>
          expect(second.result.current.data?.data).toEqual([
            { message: 'shared' },
          ]),
        );
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        expect(cancel).toHaveBeenCalledTimes(1);
        if (transition === 'disable first') first.rerender({ enabled: false });
        else first.unmount();
        if (transition === 'dispose all') second.unmount();
        await act(async () => {
          release();
          await pending;
        });
        if (transition === 'dispose all') {
          expect(refresh).not.toHaveBeenCalled();
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
        } else {
          await waitFor(() =>
            expect(second.result.current.isFetching).toBe(false),
          );
          expect(refresh).toHaveBeenCalledTimes(1);
          expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
          expect(second.result.current.data?.data).toEqual([
            { message: 'shared' },
          ]);
        }
      } finally {
        release();
        cancel.mockRestore();
        refresh.mockRestore();
        first.unmount();
        second.unmount();
        external.unmount();
        onlineManager.setOnline(previousOnline);
      }
    },
  );

  it.each(['revision', 'disable', 'unmount'] as const)(
    'does not paginate after recovery loses its committed view (%s)',
    async transition => {
      const a = createMockChartConfig({
        orderBy: 'Duration DESC',
        where: 'A',
        select: 'message',
        limit: { limit: 1 },
      });
      const b = createMockChartConfig({
        ...a,
        where: 'B',
        select: 'changed_column',
        dateRange: [new Date('2024-02-01'), new Date('2024-02-02')],
      });
      let mode: 'initial' | 'error' | 'held' = 'initial';
      let release!: () => void;
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      jest.mocked(renderChartConfig).mockImplementation(async rendered => {
        if (!isBuilderChartConfig(rendered))
          throw new Error('Builder required');
        return {
          sql: `${rendered.where} offset ${rendered.limit?.offset ?? 0}`,
          params: {},
        };
      });
      mockClickhouseClient.query.mockImplementation(
        async ({ query }: { query: string }) => {
          if (mode === 'error')
            throw Object.assign(new Error('Temporary upstream failure'), {
              status: 502,
            });
          let read = false;
          return {
            stream: () => ({
              getReader: () => ({
                read: async () => {
                  if (read) return { done: true };
                  read = true;
                  if (mode === 'held' && query.startsWith('A')) await held;
                  return {
                    done: false,
                    value: [
                      { json: () => ['message'] },
                      { json: () => ['String'] },
                      { json: () => [query] },
                    ],
                  };
                },
              }),
            }),
          };
        },
      );
      const previousOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const mounted = renderHook(
        ({ chart, enabled }) => useOffsetPaginatedQuery(chart, { enabled }),
        { wrapper, initialProps: { chart: a, enabled: true } },
      );
      try {
        await waitFor(() =>
          expect(mounted.result.current.data?.data).toEqual([
            { message: 'A offset 0' },
          ]),
        );
        mode = 'error';
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        await waitFor(
          () =>
            expect(
              mounted.result.current.isError &&
                !mounted.result.current.isFetching,
            ).toBe(true),
          { timeout: 5000 },
        );
        mode = 'held';
        let recovery!: ReturnType<typeof mounted.result.current.fetchNextPage>;
        act(() => {
          recovery = mounted.result.current.fetchNextPage();
        });
        await waitFor(() =>
          expect(mounted.result.current.isFetching).toBe(true),
        );
        if (transition === 'revision')
          mounted.rerender({ chart: b, enabled: true });
        else if (transition === 'disable')
          mounted.rerender({ chart: a, enabled: false });
        else mounted.unmount();
        await act(async () => {
          release();
          await held;
          await recovery;
        });
        expect(
          jest
            .mocked(renderChartConfig)
            .mock.calls.map(([cfg]) =>
              isBuilderChartConfig(cfg) ? cfg.limit?.offset : null,
            )
            .every(offset => offset === 0),
        ).toBe(true);
        if (transition === 'revision')
          await waitFor(() =>
            expect(mounted.result.current.data?.data).toEqual([
              { message: 'B offset 0' },
            ]),
          );
      } finally {
        release();
        mounted.unmount();
        onlineManager.setOnline(previousOnline);
      }
    },
  );

  it.each([false, true])(
    'recovers newest rows after five-page eviction and preserves the unread cursor (failed recovery=%s)',
    async failRecovery => {
      const config = createMockChartConfig({
        select: 'message',
        where: "ServiceName = 'checkout'",
        orderBy: 'Duration DESC',
        limit: { limit: 1, offset: 0 },
      });
      if (!isBuilderChartConfig(config)) throw new Error('Builder required');
      let rows = Array.from({ length: 12 }, (_, i) => `original-${i}`);
      let fail = false;
      jest.mocked(renderChartConfig).mockImplementation(async rendered => {
        if (!isBuilderChartConfig(rendered))
          throw new Error('Builder required');
        return {
          sql: `SELECT offset ${rendered.limit?.offset ?? 0}`,
          params: {},
        };
      });
      mockClickhouseClient.query.mockImplementation(
        async ({ query }: { query: string }) => {
          if (fail)
            throw Object.assign(
              new Error('ClickHouse request temporarily failed (HTTP 502).'),
              { status: 502 },
            );
          const offset = Number(query.split(' ').at(-1));
          const selected = rows.slice(offset, offset + 1);
          let read = false;
          return {
            stream: () => ({
              getReader: () => ({
                read: async () => {
                  if (read) return { done: true };
                  read = true;
                  return {
                    done: false,
                    value: [
                      { json: () => ['message'] },
                      { json: () => ['String'] },
                      ...selected.map(message => ({ json: () => [message] })),
                    ],
                  };
                },
              }),
            }),
          };
        },
      );
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, unmount } = renderHook(
        () => useOffsetPaginatedQuery(config, { isLive: true }),
        { wrapper },
      );
      try {
        await waitFor(() =>
          expect(result.current.data?.data).toEqual([
            { message: 'original-0' },
          ]),
        );
        for (let i = 1; i <= 7; i++) {
          await act(async () => {
            await result.current.fetchNextPage();
          });
          await waitFor(() => expect(result.current.isFetching).toBe(false));
        }
        const cached = queryClient.getQueryCache().getAll()[0];
        const before = cached.state.data as {
          pages: unknown[];
          pageParams: { offset: number }[];
        };
        expect(before.pages).toHaveLength(5);
        expect(before.pageParams.map(p => p.offset)).toEqual([3, 4, 5, 6, 7]);
        expect(result.current.data?.data.map(row => row.message)).toEqual(
          rows.slice(3, 8),
        );
        rows = ['fresh-match', ...rows];
        fail = failRecovery;
        const requestCount = mockClickhouseClient.query.mock.calls.length;
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        await waitFor(
          () => {
            expect(
              mockClickhouseClient.query.mock.calls.length,
            ).toBeGreaterThan(requestCount);
            expect(result.current.isFetching).toBe(false);
            expect(result.current.isError).toBe(failRecovery);
          },
          { timeout: 5000 },
        );
        if (failRecovery) {
          expect(cached.state.data).toEqual(before);
          fail = false;
          const recoveryStart = mockClickhouseClient.query.mock.calls.length;
          await act(async () => {
            await result.current.fetchNextPage();
          });
          expect(
            jest.mocked(renderChartConfig).mock.calls[recoveryStart][0],
          ).toMatchObject({ limit: { offset: 0 } });
          expect(
            jest.mocked(renderChartConfig).mock.calls.at(-1)?.[0],
          ).toMatchObject({ limit: { offset: 5 } });
          act(() => {
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
          });
          await waitFor(() => {
            expect(result.current.isFetching).toBe(false);
            expect(result.current.data?.data[0]).toEqual({
              message: 'fresh-match',
            });
          });
        }
        expect(result.current.data?.data.map(row => row.message)).toEqual(
          rows.slice(0, 5),
        );
        const recovered = cached.state.data as typeof before;
        expect(recovered.pageParams.map(p => p.offset)).toEqual([
          0, 1, 2, 3, 4,
        ]);
        const configs = jest
          .mocked(renderChartConfig)
          .mock.calls.slice(requestCount)
          .map(([chart]) => chart);
        for (const chart of configs)
          expect(chart).toMatchObject({
            select: config.select,
            where: config.where,
            dateRange: config.dateRange,
          });
        await act(async () => {
          await result.current.fetchNextPage();
        });
        expect(
          jest.mocked(renderChartConfig).mock.calls.at(-1)?.[0],
        ).toMatchObject({ limit: { offset: 5 } });
      } finally {
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each([false, true])(
    'refetches a successful query on reconnect without changing range or predicate (isLive=%s)',
    async isLive => {
      const config = createMockChartConfig({
        select: '*',
        where: "ServiceName = 'checkout'",
        // A non-timestamp sort keeps the entire selected range in one window.
        orderBy: 'Duration DESC',
      });
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['cached result'] },
          ],
        })
        .mockResolvedValueOnce({ done: true })
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['refreshed result'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, unmount } = renderHook(
        () => useOffsetPaginatedQuery(config, { isLive }),
        { wrapper },
      );

      try {
        await waitFor(() => {
          expect(result.current.isLoading).toBe(false);
          expect(result.current.isError).toBe(false);
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'cached result' },
          ]);
        });
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);

        const cachedQuery = queryClient.getQueryCache().getAll()[0];
        const originalQueryKey = cachedQuery.queryKey;
        // Infinity staleTime keeps this successful query fresh; ordinary
        // refetchOnReconnect: true would not request it again.
        expect(cachedQuery.isStale()).toBe(false);

        act(() => onlineManager.setOnline(false));
        expect(result.current.data?.data).toEqual([
          { message: 'cached result' },
        ]);
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);

        act(() => onlineManager.setOnline(true));
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'refreshed result' },
          ]);
        });

        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
        expect(renderChartConfig).toHaveBeenCalledTimes(2);
        const [initialConfig] = jest.mocked(renderChartConfig).mock.calls[0];
        const [reconnectedConfig] =
          jest.mocked(renderChartConfig).mock.calls[1];
        expect(reconnectedConfig).toEqual(initialConfig);
        expect(reconnectedConfig.dateRange).toEqual(config.dateRange);
        if (!isBuilderChartConfig(reconnectedConfig)) {
          throw new Error('Expected a builder chart config after reconnect');
        }
        expect(reconnectedConfig.where).toBe("ServiceName = 'checkout'");
        expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
        expect(queryClient.getQueryCache().getAll()[0].queryKey).toEqual(
          originalQueryKey,
        );
      } finally {
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each([false, true])(
    'restarts the newest window when reconnect interrupts paused older pagination (isLive=%s)',
    async isLive => {
      const config = createMockChartConfig({
        select: '*',
        where: "ServiceName = 'checkout'",
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-01T00:02:00Z'),
        ],
      });
      let heldEventDelivered = false;
      const snapshots: string[][] = [];
      mockClickhouseClient.query.mockImplementation(async () => {
        const rendered = jest
          .mocked(renderChartConfig)
          .mock.calls.at(-1)![0] as ChartConfigWithDateRange;
        if (!isBuilderChartConfig(rendered))
          throw new Error('Expected builder config');
        const newest =
          rendered.dateRange[1].getTime() === config.dateRange[1].getTime();
        const rows =
          newest && rendered.limit?.offset === 0
            ? heldEventDelivered
              ? ['held event', 'cached event']
              : ['cached event']
            : [];
        let readCount = 0;
        return {
          stream: () => ({
            getReader: () => ({
              read: async () => {
                if (++readCount > 1) return { done: true };
                return {
                  done: false,
                  value: [
                    { json: () => ['message'] },
                    { json: () => ['String'] },
                    ...rows.map(message => ({ json: () => [message] })),
                  ],
                };
              },
            }),
          }),
        };
      });
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, unmount } = renderHook(
        () => {
          const query = useOffsetPaginatedQuery(config, {
            isLive,
            enableSmallFirstWindow: true,
          });
          snapshots.push(query.data?.data.map(row => row.message) ?? []);
          return query;
        },
        { wrapper },
      );
      try {
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'cached event' },
          ]);
        });
        const cachedQuery = queryClient.getQueryCache().getAll()[0];
        const originalKey = cachedQuery.queryKey;
        const initialConfig = jest.mocked(renderChartConfig).mock.calls[0][0];
        await act(async () => {
          await result.current.fetchNextPage();
        });
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
        expect(result.current.hasNextPage).toBe(true);
        act(() => onlineManager.setOnline(false));
        act(() => {
          void result.current.fetchNextPage({ cancelRefetch: false });
        });
        await waitFor(() =>
          expect(cachedQuery.state.fetchStatus).toBe('paused'),
        );
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
        heldEventDelivered = true;
        act(() => onlineManager.setOnline(true));
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'held event' },
            { message: 'cached event' },
          ]);
        });
        expect(jest.mocked(renderChartConfig).mock.calls[2][0]).toEqual(
          initialConfig,
        );
        expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
        expect(cachedQuery.queryKey).toEqual(originalKey);
        expect(config.dateRange).toEqual([
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-01T00:02:00Z'),
        ]);
        for (const snapshot of snapshots)
          expect(new Set(snapshot).size).toBe(snapshot.length);
        expect(result.current.isError).toBe(false);
      } finally {
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each([
    { partialProgress: false, restartedPagination: false },
    { partialProgress: true, restartedPagination: false },
    { partialProgress: false, restartedPagination: true },
    { partialProgress: true, restartedPagination: true },
  ])(
    'restores the unread cursor when reconnect cancels streamed pagination and refetch fails (%j)',
    async ({ partialProgress, restartedPagination }) => {
      const config = createMockChartConfig({
        select: '*',
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-01T00:02:00Z'),
        ],
      });
      type ReadResult = {
        done: boolean;
        value?: { json: () => string[] }[];
      };
      let releaseCanceledRead!: (value: ReadResult) => void;
      const canceledRead = new Promise<ReadResult>(resolve => {
        releaseCanceledRead = resolve;
      });
      const canceledSignals: AbortSignal[] = [];
      const firstReplacement = restartedPagination ? 5 : 4;
      const recoveryStart = firstReplacement + 2;
      const nextPagination = recoveryStart + 2;
      const isProgress = (number: number) =>
        number === 3 || (restartedPagination && number === 4);
      let releaseCancellation!: () => void;
      const cancellation = new Promise<void>(resolve => {
        releaseCancellation = resolve;
      });
      const originalCancel = queryClient.cancelQueries.bind(queryClient);
      let cancellations = 0;
      const cancel = jest
        .spyOn(queryClient, 'cancelQueries')
        .mockImplementation((filters, options) => {
          const canceled = originalCancel(filters, options);
          return restartedPagination && ++cancellations === 1
            ? canceled.then(() => cancellation)
            : canceled;
        });
      let queryNumber = 0;
      mockClickhouseClient.query.mockImplementation(
        async ({ abort_signal }: { abort_signal: AbortSignal }) => {
          const number = ++queryNumber;
          if (number === firstReplacement || number === firstReplacement + 1) {
            throw Object.assign(new Error('Replacement refetch failed'), {
              status: 502,
            });
          }
          if (isProgress(number)) canceledSignals.push(abort_signal);
          const rows =
            number === 1 || number === recoveryStart
              ? ['cached event']
              : isProgress(number) && partialProgress
                ? ['unfinished event']
                : number === nextPagination
                  ? ['older event']
                  : [];
          let readCount = 0;
          return {
            stream: () => ({
              getReader: () => ({
                read: async () => {
                  if (++readCount === 1) {
                    return {
                      done: false,
                      value: [
                        { json: () => ['message'] },
                        { json: () => ['String'] },
                        ...rows.map(message => ({ json: () => [message] })),
                      ],
                    };
                  }
                  return isProgress(number) ? canceledRead : { done: true };
                },
              }),
            }),
          };
        },
      );
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, unmount } = renderHook(
        () => useOffsetPaginatedQuery(config, { enableSmallFirstWindow: true }),
        { wrapper },
      );
      try {
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'cached event' },
          ]);
        });
        await act(async () => {
          await result.current.fetchNextPage();
        });
        const cachedQuery = queryClient.getQueryCache().getAll()[0];
        const committedData = cachedQuery.state.data;
        act(() => {
          void result.current.fetchNextPage({ cancelRefetch: false });
        });
        await waitFor(() => {
          const progress = cachedQuery.state.data as {
            pages: { data: unknown[] }[];
          };
          expect(progress.pages).toHaveLength(3);
          expect(progress.pages[2].data).toEqual(
            partialProgress ? [{ message: 'unfinished event' }] : [],
          );
          expect(result.current.isFetching).toBe(true);
        });
        const unreadConfig = jest.mocked(renderChartConfig).mock.calls[2][0];
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        if (restartedPagination) {
          await waitFor(() => {
            expect(result.current.isFetching).toBe(false);
            expect(cachedQuery.state.data).toEqual(committedData);
          });
          act(() => {
            void result.current.fetchNextPage({ cancelRefetch: false });
          });
          await waitFor(() => {
            expect(mockClickhouseClient.query).toHaveBeenCalledTimes(4);
            const progress = cachedQuery.state.data as {
              pages: { data: unknown[] }[];
            };
            expect(progress.pages).toHaveLength(3);
            expect(progress.pages[2].data).toEqual(
              partialProgress ? [{ message: 'unfinished event' }] : [],
            );
          });
          await act(async () => {
            releaseCancellation();
            await cancellation;
          });
        }
        await waitFor(
          () => {
            expect(result.current.isFetching).toBe(false);
            expect(result.current.isError).toBe(true);
            expect(mockClickhouseClient.query).toHaveBeenCalledTimes(
              firstReplacement + 1,
            );
          },
          { timeout: 5000 },
        );
        expect(canceledSignals).toHaveLength(restartedPagination ? 2 : 1);
        for (const signal of canceledSignals) expect(signal.aborted).toBe(true);
        expect(cachedQuery.state.data).toEqual(committedData);
        expect(result.current.data?.data).toEqual([
          { message: 'cached event' },
        ]);
        await act(async () => {
          releaseCanceledRead({
            done: false,
            value: [{ json: () => ['late canceled event'] }],
          });
          await canceledRead;
        });
        expect(cachedQuery.state.data).toEqual(committedData);
        await act(async () => {
          await result.current.fetchNextPage();
        });
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(
          nextPagination,
        );
        expect(
          jest.mocked(renderChartConfig).mock.calls[nextPagination - 1][0],
        ).toEqual(unreadConfig);
        await waitFor(() =>
          expect(result.current.data?.data).toEqual([
            { message: 'cached event' },
            { message: 'older event' },
          ]),
        );
      } finally {
        releaseCancellation();
        releaseCanceledRead({ done: true });
        cancel.mockRestore();
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each([
    'disabled',
    'external',
    'unmount',
    'key change',
    'offline',
  ] as const)(
    'does not refetch after awaited reconnect cancellation loses ownership (%s)',
    async transition => {
      const config = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
      });
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['cached event'] },
          ],
        })
        .mockResolvedValue({ done: true });
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, rerender, unmount } = renderHook(
        ({ chart, enabled, external }) =>
          useOffsetPaginatedQuery(chart, {
            enabled,
            reconnectExternallyOwned: external,
          }),
        {
          wrapper,
          initialProps: { chart: config, enabled: true, external: false },
        },
      );
      let releaseCancellation!: () => void;
      const cancellation = new Promise<void>(resolve => {
        releaseCancellation = resolve;
      });
      const cancel = jest
        .spyOn(queryClient, 'cancelQueries')
        .mockReturnValue(cancellation);
      const refetch = jest.spyOn(queryClient, 'fetchInfiniteQuery');
      try {
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });
        expect(cancel).toHaveBeenCalledWith(
          {
            queryKey: queryClient.getQueryCache().getAll()[0].queryKey,
            exact: true,
          },
          { revert: true },
        );
        if (transition === 'unmount') unmount();
        else if (transition === 'offline')
          act(() => onlineManager.setOnline(false));
        else
          rerender({
            chart:
              transition === 'key change'
                ? { ...config, where: 'new predicate' }
                : config,
            enabled: transition !== 'disabled',
            external: transition === 'external',
          });
        await act(async () => {
          releaseCancellation();
          await cancellation;
        });
        expect(refetch).not.toHaveBeenCalled();
      } finally {
        releaseCancellation();
        cancel.mockRestore();
        refetch.mockRestore();
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each(['disabled', 'external', 'key change'] as const)(
    'does not cancel a former owner when reconnect occurs before passive cleanup (%s)',
    async transition => {
      const config = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
      });
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['cached event'] },
          ],
        })
        .mockResolvedValue({ done: true });
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, rerender, unmount } = renderHook(
        ({ chart, enabled, external, reconnect }) => {
          const query = useOffsetPaginatedQuery(chart, {
            enabled,
            reconnectExternallyOwned: external,
          });
          React.useLayoutEffect(() => {
            if (reconnect) {
              onlineManager.setOnline(false);
              onlineManager.setOnline(true);
            }
          }, [reconnect]);
          return query;
        },
        {
          wrapper,
          initialProps: {
            chart: config,
            enabled: true,
            external: false,
            reconnect: false,
          },
        },
      );
      const cancel = jest.spyOn(queryClient, 'cancelQueries');
      try {
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        const formerKey = queryClient.getQueryCache().getAll()[0].queryKey;
        rerender({
          chart:
            transition === 'key change'
              ? { ...config, where: 'new predicate' }
              : config,
          enabled: transition !== 'disabled',
          external: transition === 'external',
          reconnect: true,
        });
        expect(cancel).not.toHaveBeenCalledWith(
          { queryKey: formerKey, exact: true },
          { revert: true },
        );
        if (transition !== 'key change') expect(cancel).not.toHaveBeenCalled();
      } finally {
        cancel.mockRestore();
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it.each([
    { beforeSubscription: false, disabledSibling: false },
    { beforeSubscription: true, disabledSibling: false },
    { beforeSubscription: true, disabledSibling: true },
  ])(
    'refreshes a cached destination during query handoff (%j)',
    async ({ beforeSubscription, disabledSibling }) => {
      const configA = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
        where: 'A',
      });
      const configB = createMockChartConfig({ ...configA, where: 'B' });
      let delivered = false;
      mockClickhouseClient.query.mockImplementation(async () => {
        const rendered = jest.mocked(renderChartConfig).mock.calls.at(-1)![0];
        if (!isBuilderChartConfig(rendered))
          throw new Error('Expected builder config');
        const rows =
          rendered.where === 'B'
            ? delivered
              ? ['held B', 'cached B']
              : ['cached B']
            : ['cached A'];
        let readCount = 0;
        return {
          stream: () => ({
            getReader: () => ({
              read: async () =>
                ++readCount > 1
                  ? { done: true }
                  : {
                      done: false,
                      value: [
                        { json: () => ['message'] },
                        { json: () => ['String'] },
                        ...rows.map(message => ({ json: () => [message] })),
                      ],
                    },
            }),
          }),
        };
      });
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      let emitBeforeSubscription = false;
      const EarlyReconnect = ({ reconnect }: { reconnect: boolean }) => {
        React.useLayoutEffect(() => {
          if (reconnect) onlineManager.setOnline(true);
        }, [reconnect]);
        return null;
      };
      const handoffWrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <EarlyReconnect reconnect={emitBeforeSubscription} />
          {children}
        </QueryClientProvider>
      );
      const { result, rerender, unmount } = renderHook(
        ({ chart, reconnect }) => {
          const query = useOffsetPaginatedQuery(chart);
          React.useLayoutEffect(() => {
            if (reconnect && !beforeSubscription) onlineManager.setOnline(true);
          }, [reconnect]);
          return query;
        },
        {
          wrapper: handoffWrapper,
          initialProps: { chart: configB, reconnect: false },
        },
      );
      let disabledObserver: { unmount: () => void } | undefined;
      const forceFetch = jest.spyOn(queryClient, 'fetchInfiniteQuery');
      try {
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([{ message: 'cached B' }]);
        });
        const destination = queryClient.getQueryCache().getAll()[0];
        if (disabledSibling) {
          disabledObserver = renderHook(
            () => useOffsetPaginatedQuery(configB, { enabled: false }),
            { wrapper },
          );
        }
        rerender({ chart: configA, reconnect: false });
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([{ message: 'cached A' }]);
        });
        if (disabledSibling) expect(destination.isDisabled()).toBe(true);
        act(() => onlineManager.setOnline(false));
        delivered = true;
        emitBeforeSubscription = beforeSubscription;
        rerender({ chart: configB, reconnect: true });
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'held B' },
            { message: 'cached B' },
          ]);
        });
        expect(mockClickhouseClient.query).toHaveBeenCalledTimes(3);
        expect(forceFetch).toHaveBeenCalledWith(
          expect.objectContaining({
            queryKey: destination.queryKey,
            staleTime: 0,
          }),
        );
        expect(jest.mocked(renderChartConfig).mock.calls[2][0]).toEqual(
          jest.mocked(renderChartConfig).mock.calls[0][0],
        );
      } finally {
        forceFetch.mockRestore();
        disabledObserver?.unmount();
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it('revokes an unmounted owner before a sibling layout reconnect touches an external observer', async () => {
    const config = createMockChartConfig({
      select: '*',
      orderBy: 'Duration DESC',
    });
    mockReader.read
      .mockResolvedValueOnce({
        done: false,
        value: [
          { json: () => ['message'] },
          { json: () => ['String'] },
          { json: () => ['cached event'] },
        ],
      })
      .mockResolvedValue({ done: true });
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const survivor = renderHook(
      () =>
        useOffsetPaginatedQuery(config, {
          reconnectExternallyOwned: true,
        }),
      { wrapper },
    );
    const Owner = () => {
      useOffsetPaginatedQuery(config);
      return null;
    };
    const Sibling = ({ reconnect }: { reconnect: boolean }) => {
      React.useLayoutEffect(() => {
        if (reconnect) {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        }
      }, [reconnect]);
      return null;
    };
    let owner: ReturnType<typeof render> | undefined;
    const cancel = jest.spyOn(queryClient, 'cancelQueries');
    const refetch = jest.spyOn(queryClient, 'fetchInfiniteQuery');
    try {
      await waitFor(() => {
        expect(survivor.result.current.isFetching).toBe(false);
        expect(survivor.result.current.data?.data).toEqual([
          { message: 'cached event' },
        ]);
      });
      owner = render(
        <QueryClientProvider client={queryClient}>
          <Owner />
          <Sibling reconnect={false} />
        </QueryClientProvider>,
      );
      owner.rerender(
        <QueryClientProvider client={queryClient}>
          <Sibling reconnect />
        </QueryClientProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(cancel).not.toHaveBeenCalled();
      expect(refetch).not.toHaveBeenCalled();
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
      expect(survivor.result.current.data?.data).toEqual([
        { message: 'cached event' },
      ]);
    } finally {
      cancel.mockRestore();
      refetch.mockRestore();
      owner?.unmount();
      survivor.unmount();
      queryClient.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it('recovers the committed query while a different query transition is suspended', async () => {
    const config = createMockChartConfig({
      select: '*',
      orderBy: 'Duration DESC',
    });
    let delivered = false;
    mockClickhouseClient.query.mockImplementation(async () => {
      let readCount = 0;
      const rows = delivered
        ? ['held event', 'cached event']
        : ['cached event'];
      return {
        stream: () => ({
          getReader: () => ({
            read: async () =>
              ++readCount > 1
                ? { done: true }
                : {
                    done: false,
                    value: [
                      { json: () => ['message'] },
                      { json: () => ['String'] },
                      ...rows.map(message => ({ json: () => [message] })),
                    ],
                  },
          }),
        }),
      };
    });
    const suspended = new Promise<void>(() => undefined);
    const suspenseWrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <React.Suspense fallback={null}>{children}</React.Suspense>
      </QueryClientProvider>
    );
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    let transitionRendered = false;
    const { result, rerender, unmount } = renderHook(
      ({ chart, suspend }) => {
        const query = useOffsetPaginatedQuery(chart);
        if (suspend) {
          transitionRendered = true;
          throw suspended;
        }
        return query;
      },
      {
        wrapper: suspenseWrapper,
        initialProps: { chart: config, suspend: false },
      },
    );
    try {
      await waitFor(() => {
        expect(result.current.isFetching).toBe(false);
        expect(result.current.data?.data).toEqual([
          { message: 'cached event' },
        ]);
      });
      const committedQuery = queryClient.getQueryCache().getAll()[0];
      act(() =>
        React.startTransition(() =>
          rerender({
            chart: { ...config, where: 'uncommitted predicate' },
            suspend: true,
          }),
        ),
      );
      await waitFor(() => expect(transitionRendered).toBe(true));
      delivered = true;
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(() => {
        expect(committedQuery.state.fetchStatus).toBe('idle');
        const committedData = committedQuery.state.data as {
          pages: { data: unknown[] }[];
        };
        expect(committedData.pages[0].data).toEqual([
          { message: 'held event' },
          { message: 'cached event' },
        ]);
      });
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
      expect(jest.mocked(renderChartConfig).mock.calls[1][0]).toEqual(
        jest.mocked(renderChartConfig).mock.calls[0][0],
      );
    } finally {
      unmount();
      queryClient.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it('only refetches for the latest reconnect when cancellations overlap', async () => {
    const config = createMockChartConfig({
      select: '*',
      orderBy: 'Duration DESC',
    });
    mockReader.read
      .mockResolvedValueOnce({
        done: false,
        value: [
          { json: () => ['message'] },
          { json: () => ['String'] },
          { json: () => ['cached event'] },
        ],
      })
      .mockResolvedValue({ done: true });
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const { result, unmount } = renderHook(
      () => useOffsetPaginatedQuery(config),
      { wrapper },
    );
    const releases: (() => void)[] = [];
    const cancellations = [0, 1].map(
      () => new Promise<void>(resolve => releases.push(resolve)),
    );
    const cancel = jest
      .spyOn(queryClient, 'cancelQueries')
      .mockReturnValueOnce(cancellations[0])
      .mockReturnValueOnce(cancellations[1]);
    const refetch = jest
      .spyOn(queryClient, 'fetchInfiniteQuery')
      .mockResolvedValue({ pages: [], pageParams: [] });
    try {
      await waitFor(() => expect(result.current.isFetching).toBe(false));
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      expect(cancel).toHaveBeenCalledTimes(2);
      await act(async () => {
        releases[0]();
        await cancellations[0];
      });
      expect(refetch).not.toHaveBeenCalled();
      await act(async () => {
        releases[1]();
        await cancellations[1];
      });
      expect(refetch).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(3);
      expect(refetch).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: queryClient.getQueryCache().getAll()[0].queryKey,
          staleTime: 0,
        }),
      );
      expect(cancel.mock.invocationCallOrder.at(-1)).toBeLessThan(
        refetch.mock.invocationCallOrder[0],
      );
    } finally {
      for (const release of releases) release();
      cancel.mockRestore();
      refetch.mockRestore();
      unmount();
      queryClient.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it.each([false, true])(
    'does not transiently duplicate cached pages while reconnect streams (changed boundaries=%s)',
    async changedBoundaries => {
      const config = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
      });
      const snapshots: string[][] = [];
      const pageRows = changedBoundaries
        ? [['row-1', 'row-2'], ['row-3'], ['row-1'], ['row-2', 'row-3']]
        : [['row-1'], ['row-2'], ['row-1'], ['row-2']];
      const expectedRows = [...pageRows[0], ...pageRows[1]].map(message => ({
        message,
      }));
      let queryNumber = 0;
      let secondPageWaiting = false;
      let releaseSecondPage: () => void = () => undefined;
      const secondPageGate = new Promise<void>(resolve => {
        releaseSecondPage = resolve;
      });

      mockClickhouseClient.query.mockImplementation(async () => {
        const currentQuery = ++queryNumber;
        let readCount = 0;
        const reader = {
          read: async () => {
            readCount += 1;
            if (readCount === 1) {
              return {
                done: false,
                value: [
                  { json: () => ['message'] },
                  { json: () => ['String'] },
                  ...pageRows[currentQuery - 1].map(message => ({
                    json: () => [message],
                  })),
                ],
              };
            }
            // Keep the second cached page's refetch open after its data chunk,
            // so any incremental duplicate remains visible long enough to render.
            if (currentQuery === 4) {
              secondPageWaiting = true;
              await secondPageGate;
            }
            return { done: true };
          },
        };
        return { stream: () => ({ getReader: () => reader }) };
      });

      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(true);
      const { result, unmount } = renderHook(
        () => {
          const query = useOffsetPaginatedQuery(config);
          snapshots.push(query.data?.data.map(row => row.message) ?? []);
          return query;
        },
        { wrapper },
      );

      try {
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual(
            pageRows[0].map(message => ({ message })),
          );
        });
        await act(async () => {
          await result.current.fetchNextPage();
        });
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual(expectedRows);
        });
        expect(queryNumber).toBe(2);
        snapshots.length = 0;

        act(() => onlineManager.setOnline(false));
        act(() => onlineManager.setOnline(true));
        await waitFor(() => {
          expect(secondPageWaiting).toBe(true);
          expect(result.current.isFetching).toBe(true);
        });
        expect(result.current.data?.data).toEqual(expectedRows);
        expect(snapshots.length).toBeGreaterThan(0);
        for (const snapshot of snapshots) {
          expect(new Set(snapshot).size).toBe(snapshot.length);
        }

        releaseSecondPage();
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        expect(queryNumber).toBe(4);
        expect(result.current.data?.data).toEqual(expectedRows);
        for (const snapshot of snapshots) {
          expect(new Set(snapshot).size).toBe(snapshot.length);
        }
      } finally {
        releaseSecondPage();
        unmount();
        queryClient.clear();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  it('does not automatically refetch an obsolete live window on reconnect', async () => {
    const config = createMockChartConfig({
      select: '*',
      orderBy: 'Duration DESC',
    });
    mockReader.read
      .mockResolvedValueOnce({
        done: false,
        value: [
          { json: () => ['message'] },
          { json: () => ['String'] },
          { json: () => ['old live window'] },
        ],
      })
      .mockResolvedValueOnce({ done: true })
      .mockResolvedValue({ done: true });

    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    const { result, unmount } = renderHook(
      () =>
        useOffsetPaginatedQuery(config, {
          isLive: true,
          reconnectExternallyOwned: true,
        }),
      { wrapper },
    );

    try {
      await waitFor(() => {
        expect(result.current.isFetching).toBe(false);
        expect(result.current.data?.data).toEqual([
          { message: 'old live window' },
        ]);
      });
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);

      await act(async () => {
        onlineManager.setOnline(false);
      });
      await act(async () => {
        onlineManager.setOnline(true);
      });

      // Live recovery belongs to useLiveUpdate, which advances the time range;
      // the old cached observer must not issue its own redundant request.
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
      expect(renderChartConfig).toHaveBeenCalledTimes(1);
      expect(result.current.isFetching).toBe(false);
      expect(result.current.data?.data).toEqual([
        { message: 'old live window' },
      ]);
    } finally {
      unmount();
      queryClient.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  it('classifies an automatic query timeout as transient rather than user cancellation', async () => {
    jest.useFakeTimers();
    mockQueryTimeout.seconds = 1;
    mockClickhouseClient.query.mockImplementation(
      ({ abort_signal }: { abort_signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          abort_signal.addEventListener(
            'abort',
            () => {
              reject(new DOMException('The request was aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const config = createMockChartConfig();
    const { result, unmount } = renderHook(
      () => useOffsetPaginatedQuery(config),
      { wrapper },
    );

    try {
      await act(async () => {
        // While it can still wait for its turn on the server, it goes on.
        await jest.advanceTimersByTimeAsync(QUERY_WAIT_SECONDS * 1000);
      });
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
      await act(async () => {
        // One timeout, the normal retry delay, and the retry's timeout.
        await jest.advanceTimersByTimeAsync(3100 + QUERY_WAIT_SECONDS * 1000);
      });
      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(2);
      expect(result.current.isError).toBe(true);
      expect(result.current.error?.name).toBe('TimeoutError');
      expect(isTransientQueryError(result.current.error)).toBe(true);
    } finally {
      unmount();
      queryClient.clear();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it.each(['explicit cancellation', 'query-key change', 'unmount'] as const)(
    'preserves nontransient caller cancellation with a configured timeout (%s)',
    async cancellation => {
      jest.useFakeTimers();
      let requestSignal: AbortSignal | undefined;
      mockClickhouseClient.query.mockImplementationOnce(
        ({ abort_signal }: { abort_signal: AbortSignal }) => {
          requestSignal = abort_signal;
          return new Promise((_resolve, reject) => {
            abort_signal.addEventListener(
              'abort',
              () => {
                reject(
                  new DOMException('The request was aborted', 'AbortError'),
                );
              },
              { once: true },
            );
          });
        },
      );
      mockReader.read.mockResolvedValue({ done: true });
      const config = createMockChartConfig();
      const { result, rerender, unmount } = renderHook(
        (currentConfig: ChartConfigWithDateRange) =>
          useOffsetPaginatedQuery(currentConfig),
        { wrapper, initialProps: config },
      );

      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        expect(requestSignal).toBeDefined();
        expect(requestSignal?.aborted).toBe(false);

        if (cancellation === 'explicit cancellation') {
          await act(async () => {
            await queryClient.cancelQueries();
          });
        } else if (cancellation === 'query-key change') {
          rerender(createMockChartConfig({ where: 'Duration > 100' }));
        } else {
          unmount();
        }
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });

        expect(requestSignal?.aborted).toBe(true);
        expect(requestSignal?.reason?.name).toBe('AbortError');
        expect(isTransientQueryError(requestSignal?.reason)).toBe(false);
        expect(result.current.isError).toBe(false);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(31000);
        });
        expect(requestSignal?.reason?.name).toBe('AbortError');
      } finally {
        unmount();
        queryClient.clear();
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    },
  );

  it('clears the automatic timeout after a successful request', async () => {
    jest.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    mockClickhouseClient.query.mockImplementation(
      ({ abort_signal }: { abort_signal: AbortSignal }) => {
        requestSignal = abort_signal;
        return Promise.resolve({ stream: () => mockStream });
      },
    );
    mockReader.read.mockResolvedValue({ done: true });
    const config = createMockChartConfig();
    const { result, unmount } = renderHook(
      () => useOffsetPaginatedQuery(config),
      { wrapper },
    );

    try {
      await waitFor(() => expect(result.current.isFetching).toBe(false));
      expect(requestSignal).toBeDefined();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(31000);
      });
      expect(requestSignal?.aborted).toBe(false);
    } finally {
      unmount();
      queryClient.clear();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it.each([false, true])(
    'preserves cached pages when pagination is canceled (late chunk=%s)',
    async lateChunk => {
      let requestSignal: AbortSignal | undefined;
      let chunkRequested = false;
      let releaseChunk: () => void = () => undefined;
      const queuedChunk = new Promise<{
        done: boolean;
        value: { json: () => string[] }[];
      }>(resolve => {
        releaseChunk = () =>
          resolve({ done: false, value: [{ json: () => ['late chunk'] }] });
      });
      mockClickhouseClient.query.mockImplementation(
        ({ abort_signal }: { abort_signal: AbortSignal }) => {
          requestSignal = abort_signal;
          return Promise.resolve({ stream: () => mockStream });
        },
      );
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['cached page'] },
          ],
        })
        .mockResolvedValueOnce({ done: true })
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['message'] },
            { json: () => ['String'] },
            { json: () => ['in-progress page'] },
          ],
        })
        .mockImplementation(() => {
          if (lateChunk && !chunkRequested) {
            chunkRequested = true;
            return queuedChunk;
          }
          return new Promise((_resolve, reject) => {
            const rejectAbort = () =>
              reject(new DOMException('The request was aborted', 'AbortError'));
            if (requestSignal?.aborted) {
              rejectAbort();
            } else {
              requestSignal?.addEventListener('abort', rejectAbort, {
                once: true,
              });
            }
          });
        });
      const config = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
      });
      const { result, unmount } = renderHook(
        () => useOffsetPaginatedQuery(config),
        { wrapper },
      );

      try {
        await waitFor(() => {
          expect(result.current.isFetching).toBe(false);
          expect(result.current.data?.data).toEqual([
            { message: 'cached page' },
          ]);
        });
        act(() => {
          void result.current.fetchNextPage();
        });
        await waitFor(() => {
          expect(result.current.isFetching).toBe(true);
          expect(result.current.data?.data).toEqual([
            { message: 'cached page' },
            { message: 'in-progress page' },
          ]);
        });
        await act(async () => {
          await queryClient.cancelQueries();
        });
        await waitFor(() => expect(result.current.isFetching).toBe(false));
        expect(requestSignal?.aborted).toBe(true);
        expect(result.current.data?.data).toEqual([{ message: 'cached page' }]);
        if (lateChunk) {
          await act(async () => {
            releaseChunk();
            await queuedChunk;
          });
          const cachedQuery = queryClient.getQueryCache().getAll()[0];
          const cached = queryClient.getQueryData<{
            pages: { data: { message: string }[] }[];
          }>(cachedQuery.queryKey);
          expect(cached?.pages.flatMap(page => page.data)).toEqual([
            { message: 'cached page' },
          ]);
          expect(result.current.data?.data).toEqual([
            { message: 'cached page' },
          ]);
        }
        expect(result.current.isError).toBe(false);
      } finally {
        releaseChunk();
        unmount();
        queryClient.clear();
      }
    },
  );

  it.each([false, true])(
    'does not let a canceled initial read finalize newer progress (success unwind=%s)',
    async successUnwind => {
      jest.useFakeTimers();
      type CachedPages = {
        pages: { data: { message: string }[] }[];
        pageParams: { windowIndex: number; offset: number }[];
      };
      let rejectOldRead: (error: Error) => void = () => undefined;
      let finishOldRead: () => void = () => undefined;
      const oldRead = new Promise<{ done: boolean }>((resolve, reject) => {
        rejectOldRead = reject;
        finishOldRead = () => resolve({ done: true });
      });
      let oldReadCount = 0;
      const oldReader = {
        read: () => {
          oldReadCount += 1;
          if (!successUnwind || oldReadCount > 30) return oldRead;
          return Promise.resolve({
            done: false,
            value:
              oldReadCount === 1
                ? [
                    { json: () => ['message'] },
                    { json: () => ['String'] },
                    { json: () => ['old progress'] },
                  ]
                : [{ json: () => ['old progress'] }],
          });
        },
      };
      let replacementParam: unknown;
      let replacementProgress: { message: string }[] | undefined;
      let finishNewRead: () => void = () => undefined;
      const newRead = new Promise<{ done: boolean }>(resolve => {
        finishNewRead = () => resolve({ done: true });
      });
      const newReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: [
              { json: () => ['message'] },
              { json: () => ['String'] },
              { json: () => ['new request progress'] },
            ],
          })
          .mockImplementation(() => {
            const cachedQuery = queryClient.getQueryCache().getAll()[0];
            const progress = queryClient.getQueryData<CachedPages>(
              cachedQuery.queryKey,
            );
            replacementParam = progress?.pageParams[0];
            replacementProgress = progress?.pages.flatMap(page => page.data);
            return newRead;
          }),
      };
      mockClickhouseClient.query
        .mockResolvedValueOnce({
          stream: () => ({ getReader: () => oldReader }),
        })
        .mockResolvedValueOnce({
          stream: () => ({ getReader: () => newReader }),
        });
      const config = createMockChartConfig({
        select: '*',
        orderBy: 'Duration DESC',
      });
      const { unmount } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });
      const flushMicrotasks = async () => {
        for (let i = 0; i < 100; i++) await Promise.resolve();
      };

      try {
        // Leave observer notification timers queued, so initialPageParam is reused
        // when cancel + replacement start before a React rerender.
        await act(flushMicrotasks);
        const cachedQuery = queryClient.getQueryCache().getAll()[0];
        const originalPageParam = queryClient.getQueryData<CachedPages>(
          cachedQuery.queryKey,
        )?.pageParams[0];
        expect(originalPageParam).toBeDefined();
        await act(async () => {
          if (successUnwind) {
            // The deepest read passes its abort check, then cancellation arrives
            // while its recursive callers are still unwinding successful reads.
            finishOldRead();
            await Promise.resolve();
          }
          await queryClient.cancelQueries();
          void queryClient.refetchQueries();
          await flushMicrotasks();
        });
        expect(replacementParam).toBe(originalPageParam);
        expect(replacementProgress).toEqual([
          { message: 'new request progress' },
        ]);
        expect(
          queryClient
            .getQueryData<CachedPages>(cachedQuery.queryKey)
            ?.pages.flatMap(page => page.data),
        ).toEqual([{ message: 'new request progress' }]);

        await act(async () => {
          rejectOldRead(
            new DOMException('The request was aborted', 'AbortError'),
          );
          await flushMicrotasks();
        });
        expect(
          queryClient
            .getQueryData<CachedPages>(cachedQuery.queryKey)
            ?.pages.flatMap(page => page.data),
        ).toEqual([{ message: 'new request progress' }]);
      } finally {
        rejectOldRead(
          new DOMException('The request was aborted', 'AbortError'),
        );
        finishNewRead();
        unmount();
        queryClient.clear();
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    },
  );

  describe('Time Window Generation', () => {
    it('should generate correct time windows for 24-hour range', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
            { json: () => ['2024-01-01T02:00:00Z', 'test log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the first 15-min window (working backwards from end date)
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-01T23:45:00Z'), // endDate - 15m
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-02T00:00:00Z'), // endDate
      );
      expect(result.current.data?.window.direction).toEqual('DESC');
    });

    it('should generate correct time windows for 24-hour range with ascending sort order', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
        orderBy: 'Timestamp ASC',
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
            { json: () => ['2024-01-01T02:00:00Z', 'test log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the first 15-min window (working forwards from start date)
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-01T00:00:00Z'), // startDate
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-01T00:15:00Z'), // endDate + 15m
      );
      expect(result.current.data?.window.direction).toEqual('ASC');
    });

    it('should not use time windows if first ordering is not on timestamp', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
        orderBy: 'ServiceName',
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
            { json: () => ['2024-01-01T02:00:00Z', 'test log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the entire range, without windowing
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-01T00:00:00Z'), // startDate
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-02T00:00:00Z'), // endDate + 6h
      );
      expect(result.current.data?.window.direction).toEqual('DESC');
    });

    it('should finish pagination when windowing is not being used', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
        orderBy: 'ServiceName', // Not using windowing
      });

      // Mock the reader to return empty data for the first page
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the entire range, without windowing
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-01T00:00:00Z'), // startDate
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-02T00:00:00Z'), // endDate
      );
      expect(result.current.data?.window.direction).toEqual('DESC');
      expect(result.current.hasNextPage).toEqual(false); // There should be no more pages, since no results were found
    });

    it('should handle very large time ranges with progressive bucketing', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-05T00:00:00Z'), // 4 days
        ] as [Date, Date],
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the first window
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);

      // Should have more pages available due to large time range
      expect(result.current.hasNextPage).toBe(true);
    });

    it('should handle a time range with the same start and end date by generating one window', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-01T00:00:00Z'), // same start and end date
        ] as [Date, Date],
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data from the first window
      expect(result.current.data).toBeDefined();
      expect(result.current.data?.window.windowIndex).toBe(0);

      // Should have more pages available due to large time range
      expect(result.current.hasNextPage).toBe(true);
    });
  });

  describe('Pagination Within Time Windows', () => {
    it('should paginate within the same time window', async () => {
      const config = createMockChartConfig({
        limit: { limit: 2, offset: 0 },
      });

      // Mock the reader to return first batch
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
            { json: () => ['2024-01-01T02:00:00Z', 'test log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have 2 results from first page
      expect(result.current.data?.data).toHaveLength(2);
      expect(result.current.hasNextPage).toBe(true);

      // Mock next page data
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T03:00:00Z', 'test log 3'] },
            { json: () => ['2024-01-01T04:00:00Z', 'test log 4'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      // Fetch next page
      await act(async () => {
        await result.current.fetchNextPage();
      });

      await waitFor(() => {
        expect(result.current.data?.data).toHaveLength(4);
      });

      // Should still have more pages available in current window
      expect(result.current.hasNextPage).toBe(true);
    });
  });

  describe('Moving Between Time Windows', () => {
    it('should move to next time window when current window is exhausted', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
        limit: { limit: 100, offset: 0 },
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Verify we're in the first window
      expect(result.current.data?.window.windowIndex).toBe(0);
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-01T23:45:00Z'), // endDate - 15m
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-02T00:00:00Z'), // endDate
      );

      // Test that pagination within the same window works
      expect(result.current.hasNextPage).toBe(true);
    });

    it('should handle progressive window sizes correctly', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-03T00:00:00Z'), // 2 days
        ] as [Date, Date],
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // First window: 15-min (working backwards from end date)
      expect(result.current.data?.window.startTime).toEqual(
        new Date('2024-01-02T23:45:00Z'), // endDate - 15m
      );
      expect(result.current.data?.window.endTime).toEqual(
        new Date('2024-01-03T00:00:00Z'), // endDate
      );

      // Test that pagination within the same window works
      expect(result.current.hasNextPage).toBe(true);
    });

    it('should test window transition logic in isolation', () => {
      // Test the time window generation logic directly
      const startDate = new Date('2024-01-01T00:00:00Z');
      const endDate = new Date('2024-01-02T00:00:00Z');

      // For a 24-hour range, we should get multiple windows
      const duration = endDate.getTime() - startDate.getTime();
      expect(duration).toBe(24 * 60 * 60 * 1000); // 24 hours

      // The hook should generate windows working backwards from end date
      // This test validates the core logic without React Query complexity
    });
  });

  describe('Data Flattening and Aggregation', () => {
    it('should preserve all data rows if headers span multiple stream chunks', async () => {
      const config = createMockChartConfig();

      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [{ json: () => ['timestamp', 'message'] }],
        })
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'first log'] },
            { json: () => ['2024-01-01T02:00:00Z', 'second log'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(result.current.data?.data).toHaveLength(2);
      expect(result.current.data?.data).toEqual([
        { timestamp: '2024-01-01T01:00:00Z', message: 'first log' },
        { timestamp: '2024-01-01T02:00:00Z', message: 'second log' },
      ]);
    });

    it('should flatten data from multiple windows correctly', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
      });

      // Mock the reader to return data for first window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'window 1 log 1'] },
            { json: () => ['2024-01-01T02:00:00Z', 'window 1 log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have 2 results from first window
      expect(result.current.data?.data).toHaveLength(2);
      expect(result.current.data?.data[0].message).toBe('window 1 log 1');
      expect(result.current.data?.data[1].message).toBe('window 1 log 2');

      // Mock data for second window
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T07:00:00Z', 'window 2 log 1'] },
            { json: () => ['2024-01-01T08:00:00Z', 'window 2 log 2'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      // Fetch next page
      await act(async () => {
        await result.current.fetchNextPage();
      });

      await waitFor(() => {
        expect(result.current.data?.data).toHaveLength(4);
      });

      // Should have combined data from both windows
      expect(result.current.data?.data[0].message).toBe('window 1 log 1');
      expect(result.current.data?.data[1].message).toBe('window 1 log 2');
      expect(result.current.data?.data[2].message).toBe('window 2 log 1');
      expect(result.current.data?.data[3].message).toBe('window 2 log 2');
    });

    it('should maintain metadata consistency across windows', async () => {
      const config = createMockChartConfig();

      // Mock the reader to return data with metadata
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message', 'level'] },
            { json: () => ['DateTime', 'String', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log 1', 'info'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have correct metadata
      expect(result.current.data?.meta).toHaveLength(3);
      expect(result.current.data?.meta[0].name).toBe('timestamp');
      expect(result.current.data?.meta[0].type).toBe('DateTime');
      expect(result.current.data?.meta[1].name).toBe('message');
      expect(result.current.data?.meta[1].type).toBe('String');
      expect(result.current.data?.meta[2].name).toBe('level');
      expect(result.current.data?.meta[2].type).toBe('String');
    });
  });

  describe('Error Handling', () => {
    it('should handle ClickHouse query errors gracefully', async () => {
      const config = createMockChartConfig();

      // Mock the clickhouse client to throw an error during query execution
      mockClickhouseClient.query.mockRejectedValue(
        new ClickHouseQueryError('Query failed', 'SELECT * FROM traces'),
      );

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isError).toBe(true), {
        timeout: 5000,
      });

      expect(result.current.error).toBeInstanceOf(ClickHouseQueryError);
      expect(result.current.error?.message).toBe('Query failed');
    });

    it('should handle invalid time window errors', async () => {
      const config = createMockChartConfig({
        dateRange: [
          new Date('2024-01-02T00:00:00Z'), // End date before start date
          new Date('2024-01-01T00:00:00Z'),
        ] as [Date, Date],
      });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      // Should handle invalid date range gracefully
      expect(result.current.isLoading).toBe(true);
    });
  });

  describe('Live Mode vs Historical Mode', () => {
    it('should handle live mode with different caching strategy', async () => {
      const config = createMockChartConfig();

      // Mock the reader to return data
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'live log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(config, { isLive: true }),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Should have data in live mode
      expect(result.current.data?.data).toHaveLength(1);
      expect(result.current.data?.data[0].message).toBe('live log 1');
    });

    it('should limit pages in live mode for memory management', async () => {
      const config = createMockChartConfig();

      // Mock the reader to return data
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'live log 1'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(config, { isLive: true }),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Live mode should have more aggressive garbage collection
      // This is tested through the maxPages and gcTime configuration
      expect(result.current.data).toBeDefined();
    });
  });

  describe('Query Key Management', () => {
    it('should generate unique query keys for different configurations', async () => {
      const config1 = createMockChartConfig({
        connection: 'connection1',
      });

      const config2 = createMockChartConfig({
        connection: 'connection2',
      });

      // Mock the reader to return data for both configs
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'config1 log'] },
          ],
        })
        .mockResolvedValueOnce({ done: true })
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'config2 log'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result: result1 } = renderHook(
        () => useOffsetPaginatedQuery(config1),
        { wrapper },
      );

      await waitFor(() => expect(result1.current.isLoading).toBe(false));
      expect(result1.current.data?.data[0].message).toBe('config1 log');

      // Reset mocks for second config
      jest.clearAllMocks();
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'config2 log'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result: result2 } = renderHook(
        () => useOffsetPaginatedQuery(config2),
        { wrapper },
      );

      await waitFor(() => expect(result2.current.isLoading).toBe(false));
      expect(result2.current.data?.data[0].message).toBe('config2 log');
    });
  });

  describe('RawSqlChartConfig', () => {
    it('should execute raw SQL query without time windowing and not paginate', async () => {
      const rawSqlConfig = {
        configType: 'sql' as const,
        sqlTemplate: 'SELECT status, count() FROM logs GROUP BY status',
        connection: 'conn-1',
        displayType: undefined,
        dateRange: [
          new Date('2024-01-01T00:00:00Z'),
          new Date('2024-01-02T00:00:00Z'),
        ] as [Date, Date],
      };

      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['status', 'count()'] },
            { json: () => ['String', 'UInt64'] },
            { json: () => ['error', 42] },
            { json: () => ['info', 100] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Raw SQL config should be passed through to renderChartConfig unchanged
      expect(renderChartConfig).toHaveBeenCalledTimes(1);
      expect(jest.mocked(renderChartConfig).mock.calls[0][0]).toMatchObject({
        configType: 'sql',
        sqlTemplate: 'SELECT status, count() FROM logs GROUP BY status',
      });

      // Should have data
      expect(result.current.data?.data).toHaveLength(2);
      expect(result.current.data?.data[0]).toEqual({
        status: 'error',
        'count()': 42,
      });

      // Pagination is disabled for raw SQL
      expect(result.current.hasNextPage).toBe(false);
    });
  });

  describe('ClickHouse Settings (readonly and max_result_rows)', () => {
    const rawSqlConfig = {
      configType: 'sql' as const,
      sqlTemplate: 'SELECT status, count() FROM logs GROUP BY status',
      connection: 'conn-1',
      displayType: undefined,
      dateRange: [
        new Date('2024-01-01T00:00:00Z'),
        new Date('2024-01-02T00:00:00Z'),
      ] as [Date, Date],
    };

    const mockRawSqlRead = () => {
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['status', 'count()'] },
            { json: () => ['String', 'UInt64'] },
            { json: () => ['error', 42] },
          ],
        })
        .mockResolvedValueOnce({ done: true });
    };

    it('should set readonly=2, result_overflow_mode=break, and max_result_rows=MAX_TABLE_ROWS when no existing setting', async () => {
      mockMetadata.getSetting.mockResolvedValue(null);
      mockRawSqlRead();

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
      const clickhouseSettings =
        mockClickhouseClient.query.mock.calls[0][0].clickhouse_settings;
      expect(clickhouseSettings.readonly).toBe('2');
      expect(clickhouseSettings.max_result_rows).toBe('10000');
      expect(clickhouseSettings.result_overflow_mode).toBe('break');
    });

    it('should use MAX_TABLE_ROWS when existingMaxResultRowsSetting is 0', async () => {
      mockMetadata.getSetting.mockResolvedValue('0');
      mockRawSqlRead();

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const clickhouseSettings =
        mockClickhouseClient.query.mock.calls[0][0].clickhouse_settings;
      expect(clickhouseSettings.max_result_rows).toBe('10000');
    });

    it('should use existingMaxResultRowsSetting when it is less than MAX_TABLE_ROWS', async () => {
      mockMetadata.getSetting.mockResolvedValue('5000');
      mockRawSqlRead();

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const clickhouseSettings =
        mockClickhouseClient.query.mock.calls[0][0].clickhouse_settings;
      expect(clickhouseSettings.max_result_rows).toBe('5000');
    });

    it('should cap max_result_rows at MAX_TABLE_ROWS when existingMaxResultRowsSetting exceeds it', async () => {
      mockMetadata.getSetting.mockResolvedValue('50000');
      mockRawSqlRead();

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const clickhouseSettings =
        mockClickhouseClient.query.mock.calls[0][0].clickhouse_settings;
      expect(clickhouseSettings.max_result_rows).toBe('10000');
    });

    it('should query getSetting with the correct settingName and connectionId', async () => {
      mockRawSqlRead();

      const { result } = renderHook(
        () => useOffsetPaginatedQuery(rawSqlConfig),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(mockMetadata.getSetting).toHaveBeenCalledWith({
        settingName: 'max_result_rows',
        connectionId: 'conn-1',
      });
    });

    it('should not set readonly or max_result_rows for builder configs', async () => {
      const config = createMockChartConfig();

      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'message'] },
            { json: () => ['DateTime', 'String'] },
            { json: () => ['2024-01-01T01:00:00Z', 'test log'] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(mockClickhouseClient.query).toHaveBeenCalledTimes(1);
      const clickhouseSettings =
        mockClickhouseClient.query.mock.calls[0][0].clickhouse_settings;
      expect(clickhouseSettings.readonly).toBeUndefined();
      expect(clickhouseSettings.max_result_rows).toBeUndefined();
      expect(clickhouseSettings.result_overflow_mode).toBeUndefined();

      // getSetting should not be called for builder configs
      expect(mockMetadata.getSetting).not.toHaveBeenCalled();
    });
  });

  describe('MV Optimization Integration', () => {
    it('should optimize queries using MVs when possible', async () => {
      const config = createMockChartConfig({
        from: {
          databaseName: 'default',
          tableName: 'otel_spans',
        },
        select: [
          {
            valueExpression: 'Duration',
            aggFn: 'avg',
          },
        ],
      });

      const optimizedConfig = createMockChartConfig({
        from: {
          databaseName: 'default',
          tableName: 'metrics_rollup_1m',
        },
        select: [
          {
            valueExpression: 'avg__Duration',
            aggFn: 'avgMerge',
          },
        ],
      });

      // Mock MV optimization to return an optimized config.
      if (!isBuilderChartConfig(optimizedConfig)) {
        throw new Error('Expected a builder config for MV optimization');
      }
      jest
        .mocked(useMVOptimizationExplanation)
        .mockReturnValue(
          successfulOptimizationResult({ optimizedConfig, explanations: [] }),
        );

      // Mock the reader to return data
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'avg_duration'] },
            { json: () => ['DateTime', 'Float64'] },
            { json: () => ['2024-01-01T01:00:00Z', 123.45] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      // Verify the query was executed with the optimized config
      expect(renderChartConfig).toHaveBeenCalledTimes(1);
      expect(
        jest
          .mocked(renderChartConfig)
          .mock.calls.every(
            call =>
              isBuilderChartConfig(call[0]) &&
              call[0].from.tableName === 'metrics_rollup_1m',
          ),
      ).toBeTruthy();

      // Verify data was returned successfully
      expect(result.current.data?.data).toHaveLength(1);
    });

    it('should not execute query while useMVOptimizationExplanation is in loading state', async () => {
      const config = createMockChartConfig({
        from: {
          databaseName: 'default',
          tableName: 'otel_spans',
        },
        select: [
          {
            valueExpression: 'Duration',
            aggFn: 'avg',
          },
        ],
      });

      const optimizedConfig = createMockChartConfig({
        from: {
          databaseName: 'default',
          tableName: 'metrics_rollup_1m',
        },
        select: [
          {
            valueExpression: 'avg__Duration',
            aggFn: 'avgMerge',
          },
        ],
      });

      // Mock MV optimization to be in loading state.
      jest
        .mocked(useMVOptimizationExplanation)
        .mockReturnValue(loadingOptimizationResult());

      const { result } = renderHook(() => useOffsetPaginatedQuery(config), {
        wrapper,
      });

      // Wait a bit to ensure query doesn't execute
      await new Promise(resolve => setTimeout(resolve, 100));

      // Verify the query is still in loading state because MV optimization is loading
      expect(result.current.isLoading).toBe(true);

      // Verify that renderChartConfig was NOT called because MV optimization is still loading
      expect(renderChartConfig).not.toHaveBeenCalled();

      // Now mock the MV optimization to finish loading.
      if (!isBuilderChartConfig(optimizedConfig)) {
        throw new Error('Expected a builder config for MV optimization');
      }
      jest
        .mocked(useMVOptimizationExplanation)
        .mockReturnValue(
          successfulOptimizationResult({ optimizedConfig, explanations: [] }),
        );

      // Mock the reader to return data
      mockReader.read
        .mockResolvedValueOnce({
          done: false,
          value: [
            { json: () => ['timestamp', 'avg_duration'] },
            { json: () => ['DateTime', 'Float64'] },
            { json: () => ['2024-01-01T01:00:00Z', 123.45] },
          ],
        })
        .mockResolvedValueOnce({ done: true });

      // Force a re-render to pick up the new mock value
      const { result: result2 } = renderHook(
        () => useOffsetPaginatedQuery(config),
        {
          wrapper,
        },
      );

      await waitFor(() => expect(result2.current.isLoading).toBe(false));

      // Verify the query was executed with the optimized config after MV optimization finished
      expect(renderChartConfig).toHaveBeenCalledTimes(1);
      expect(
        jest
          .mocked(renderChartConfig)
          .mock.calls.every(
            call =>
              isBuilderChartConfig(call[0]) &&
              call[0].from.tableName === 'metrics_rollup_1m',
          ),
      ).toBeTruthy();

      expect(result2.current.data?.data).toHaveLength(1);
    });
  });
});
