import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { omit } from 'lodash';
import ms from 'ms';
import type {
  ClickHouseSettings,
  ResponseJSON,
  Row,
} from '@hyperdx/common-utils/dist/clickhouse';
import {
  ChSql,
  ClickHouseQueryError,
  ColumnMetaType,
} from '@hyperdx/common-utils/dist/clickhouse';
import { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import {
  isFirstOrderByAscending,
  isTimestampExpressionInFirstOrderBy,
} from '@hyperdx/common-utils/dist/core/utils';
import {
  isBuilderChartConfig,
  isPromqlChartConfig,
  isRawSqlChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import {
  ChartConfigWithOptTimestamp,
  TSource,
} from '@hyperdx/common-utils/dist/types';
import {
  onlineManager,
  QueryClient,
  QueryFunction,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';

import api from '@/api';
import { getClickhouseClient } from '@/clickhouse';
import { QUERY_WAIT_SECONDS } from '@/defaults';
import { MAX_TABLE_ROWS } from '@/HDXMultiSeriesTableChart';
import { useMetadataWithSettings } from '@/hooks/useMetadata';
import { useMVOptimizationExplanation } from '@/hooks/useMVOptimizationExplanation';
import { useSource } from '@/source';
import { isTransientQueryError } from '@/utils/isTransientQueryError';
import {
  DEFAULT_TIME_WINDOWS_SECONDS,
  generateTimeWindowsAscending,
  generateTimeWindowsDescending,
  ONE_MIN_WINDOW,
  TimeWindow,
} from '@/utils/searchWindows';

type TQueryKey = readonly [
  string,
  ChartConfigWithOptTimestamp,
  number | undefined,
];

function queryKeyFn(
  prefix: string,
  config: ChartConfigWithOptTimestamp,
  queryTimeout?: number,
): TQueryKey {
  return [prefix, config, queryTimeout];
}

type TPageParam = {
  windowIndex: number;
  offset: number;
};

type TQueryFnData = {
  data: Record<string, any>[];
  meta: ColumnMetaType[];
  chSql: ChSql;
  window: TimeWindow;
  pageParam: TPageParam;
};

type TData = {
  pages: TQueryFnData[];
  pageParams: TPageParam[];
};

type QueryMeta = {
  queryClient: QueryClient;
  hasPreviousQueries: boolean;
  windowDurationsSeconds: number[];
  metadata: Metadata;
  optimizedConfig?: ChartConfigWithOptTimestamp;
  source: TSource | undefined;
};

type ReconnectOwner = {
  refresh: () => Promise<unknown>;
  observeOnline: (online: boolean) => void;
};
type ReconnectGroup = {
  owners: Set<ReconnectOwner>;
  generation: number;
  onOnline: (online: boolean) => void;
  unsubscribe: () => void;
};
// A Query can have several mounted views. Reconnect is work owned by that
// Query, not by each observer; siblings must not cancel each other's refresh.
const reconnectGroups = new WeakMap<QueryClient, Map<object, ReconnectGroup>>();

// Get time window from page param
function getTimeWindowFromPageParam(
  config: ChartConfigWithOptTimestamp,
  pageParam: TPageParam,
  windowDurationsSeconds: number[],
): TimeWindow {
  const [startDate, endDate] = config.dateRange;
  const windows =
    isBuilderChartConfig(config) && isFirstOrderByAscending(config.orderBy)
      ? generateTimeWindowsAscending(startDate, endDate, windowDurationsSeconds)
      : generateTimeWindowsDescending(
          startDate,
          endDate,
          windowDurationsSeconds,
        );
  const window = windows[pageParam.windowIndex];
  if (window == null) {
    throw new Error('Invalid time window for page param');
  }
  return window;
}

// Calculate next page param based on current results and window
function getNextPageParam(
  lastPage: TQueryFnData | null,
  config: ChartConfigWithOptTimestamp,
  windowDurationsSeconds: number[],
): TPageParam | undefined {
  // Pagination is not supported for raw SQL or PromQL tables since they may not be ordered at all.
  if (
    lastPage == null ||
    isRawSqlChartConfig(config) ||
    isPromqlChartConfig(config)
  ) {
    return undefined;
  }

  const [startDate, endDate] = config.dateRange;
  const windows = isFirstOrderByAscending(config.orderBy)
    ? generateTimeWindowsAscending(startDate, endDate, windowDurationsSeconds)
    : generateTimeWindowsDescending(startDate, endDate, windowDurationsSeconds);
  const currentWindow = lastPage.window;

  // If we have results in the current window, continue paginating within it
  if (lastPage.data.length > 0) {
    return {
      windowIndex: currentWindow.windowIndex,
      offset: lastPage.pageParam.offset + lastPage.data.length,
    };
  }

  // If no more results in current window, move to next window (if windowing is being used)
  const shouldUseWindowing =
    isBuilderChartConfig(config) && isTimestampExpressionInFirstOrderBy(config);
  const nextWindowIndex = currentWindow.windowIndex + 1;
  if (shouldUseWindowing && nextWindowIndex < windows.length) {
    return {
      windowIndex: nextWindowIndex,
      offset: 0,
    };
  }

  return undefined;
}

const queryFn: QueryFunction<TQueryFnData, TQueryKey, TPageParam> = async ({
  queryKey,
  pageParam: requestedPageParam,
  signal,
  meta,
}) => {
  if (meta == null) {
    throw new Error('Query missing client meta');
  }

  const {
    queryClient,
    windowDurationsSeconds,
    metadata,
    hasPreviousQueries,
    optimizedConfig,
    source,
  } = meta as QueryMeta;

  // Refetching can change every subsequent page's offset/window. Use the
  // actual fetch intent, not cached page-param membership, to decide whether
  // streamed progress may append to the existing result set.
  const cachedQuery = queryClient
    .getQueryCache()
    .find({ queryKey, exact: true });
  const isPagination =
    cachedQuery?.state.fetchMeta?.fetchMore?.direction === 'forward';
  const isInitialFetch = cachedQuery?.state.data == null;
  const cachedData = cachedQuery?.state.data as TData | undefined;
  // An infinite refetch starts at its first retained cursor. After maxPages
  // eviction that cursor is historical; rebuild from the original window.
  // Following pages use the actual cursor returned by each completed request.
  const pageParam =
    !isPagination && requestedPageParam === cachedData?.pageParams[0]
      ? { windowIndex: 0, offset: 0 }
      : requestedPageParam;
  const isStreamingIncrementally =
    isPagination || (isInitialFetch && !hasPreviousQueries);

  const queryTimeout = queryKey[2];
  const clickhouseClient = getClickhouseClient({ queryTimeout });

  const rawConfig = queryKey[1];
  const config = optimizedConfig ?? rawConfig;

  // Get the time window for this page
  const shouldUseWindowing =
    isBuilderChartConfig(config) && isTimestampExpressionInFirstOrderBy(config);
  const timeWindow = shouldUseWindowing
    ? getTimeWindowFromPageParam(config, pageParam, windowDurationsSeconds)
    : {
        startTime: config.dateRange[0],
        endTime: config.dateRange[1],
        windowIndex: 0,
        direction: 'DESC' as const,
      };

  // Create config with windowed date range
  const windowedConfig = isBuilderChartConfig(config)
    ? {
        ...config,
        dateRange: [timeWindow.startTime, timeWindow.endTime] as [Date, Date],
        limit: {
          limit: config.limit?.limit,
          offset: pageParam.offset,
        },
      }
    : config;

  const query = await renderChartConfig(
    windowedConfig,
    metadata,
    source?.querySettings,
  );

  const clickHouseSettings: ClickHouseSettings = {};
  if (isRawSqlChartConfig(config)) {
    // Readonly = 2 means the query is readonly but can still specify query settings.
    clickHouseSettings.readonly = '2';

    const existingMaxResultRowsSetting = await metadata.getSetting({
      settingName: 'max_result_rows',
      connectionId: config.connection,
    });

    const maxResultRows =
      existingMaxResultRowsSetting != null &&
      Number(existingMaxResultRowsSetting) > 0
        ? Math.min(Number(existingMaxResultRowsSetting), MAX_TABLE_ROWS)
        : MAX_TABLE_ROWS;

    // result_overflow_mode=break will prevent an error when the result set exceeds max_result_rows,
    // and instead just return the first max_result_rows rows.
    clickHouseSettings.max_result_rows = String(maxResultRows);
    clickHouseSettings.result_overflow_mode = 'break';
  }

  // Keep caller cancellation connected even when a configured query timeout
  // is present, and retain timeout provenance if the transport throws AbortError.
  const abortController = queryTimeout ? new AbortController() : undefined;
  const timeoutError = new DOMException('Query timed out', 'TimeoutError');
  const forwardAbort = () => abortController?.abort(signal.reason);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (abortController && queryTimeout) {
    signal.addEventListener('abort', forwardAbort, { once: true });
    if (signal.aborted) {
      forwardAbort();
    } else {
      timeout = setTimeout(
        () => abortController.abort(timeoutError),
        (queryTimeout + QUERY_WAIT_SECONDS) * 1000,
      );
    }
  }

  const requestSignal = abortController?.signal ?? signal;
  const throwIfAborted = () => {
    if (requestSignal.aborted) {
      throw (
        requestSignal.reason ?? new DOMException('Query canceled', 'AbortError')
      );
    }
  };
  try {
    throwIfAborted();
    const resultSet =
      await clickhouseClient.query<'JSONCompactEachRowWithNamesAndTypes'>({
        query: query.sql,
        query_params: query.params,
        format: 'JSONCompactEachRowWithNamesAndTypes',
        abort_signal: requestSignal,
        connectionId: config.connection,
        clickhouse_settings: clickHouseSettings,
      });

    // A response/chunk already queued by the transport may arrive after cancel.
    throwIfAborted();
    const stream = resultSet.stream();

    const reader = stream.getReader();

    const headerRows: Row<unknown[], 'JSONCompactEachRowWithNamesAndTypes'>[] =
      [];

    if (isStreamingIncrementally) {
      queryClient.setQueryData<TData>(queryKey, (oldData): TData => {
        const EMPTY_PAGE: TQueryFnData = {
          data: [],
          meta: [],
          chSql: { sql: '', params: {} },
          window: timeWindow,
          pageParam,
        };
        if (oldData == null) {
          return {
            pages: [EMPTY_PAGE],
            pageParams: [pageParam],
          };
        }

        return {
          pages: [...oldData.pages, EMPTY_PAGE],
          pageParams: [...oldData.pageParams, pageParam],
        };
      });
    }

    const queryResultMeta: NonNullable<ResponseJSON['meta']> = [];
    // Buffer for all data rows for the current query
    const queryResultData: Record<string, unknown>[] = [];

    async function read(): Promise<void> {
      const { done, value } = await reader.read();
      throwIfAborted();

      if (done || value == null) {
        return;
      }

      if (queryResultMeta.length === 0) {
        headerRows.push(...value);
      }

      if (queryResultMeta.length > 0 || headerRows.length >= 2) {
        let dataRows = value;
        if (queryResultMeta.length === 0) {
          const names = headerRows[0].json<string[]>();
          const values = headerRows[1].json<string[]>();

          if (names.length !== values.length) {
            throw new Error(
              'Invalid JSONCompactEachRowWithNamesAndTypes header rows',
            );
          }

          for (let i = 0; i < names.length; i++) {
            queryResultMeta.push({
              name: names[i],
              type: values[i],
            });
          }

          dataRows = headerRows.slice(2);
          headerRows.length = 0;
        }

        const rowObjs: Record<string, unknown>[] = [];
        for (let i = 0; i < dataRows.length; i++) {
          const rowArr = dataRows[i].json();
          const rowObj: Record<string, unknown> = {};
          for (let j = 0; j < rowArr.length; j++) {
            rowObj[queryResultMeta[j].name] = rowArr[j];
          }

          rowObjs.push(rowObj);
          queryResultData.push(rowObj);
        }

        if (isStreamingIncrementally) {
          queryClient.setQueryData<TData>(queryKey, oldData => {
            if (
              requestSignal.aborted ||
              oldData == null ||
              oldData.pageParams[oldData.pageParams.length - 1] !== pageParam
            ) {
              return oldData;
            }

            const oldPages = oldData.pages.slice(0, -1);
            const page = oldData.pages[oldData.pages.length - 1];

            return {
              pages: [
                ...oldPages,
                {
                  ...page,
                  data: [...(page.data ?? []), ...rowObjs],
                  meta: queryResultMeta,
                  chSql: query,
                  window: timeWindow,
                },
              ],
              pageParams: oldData.pageParams,
            };
          });
        }
      }

      return await read();
    }

    function deleteProgressCache() {
      queryClient.setQueryData<TData>(queryKey, oldData => {
        if (oldData == null) {
          return;
        }
        // TanStack may already have reverted a canceled fetch. Only remove
        // this request's progress page, never the restored cached last page.
        if (oldData.pageParams[oldData.pageParams.length - 1] !== pageParam) {
          return oldData;
        }

        return {
          pages: oldData.pages.slice(0, -1),
          pageParams: oldData.pageParams.slice(0, -1),
        };
      });
    }

    try {
      await read();
      // Cancellation can arrive while successful recursive reads unwind.
      throwIfAborted();
    } catch (e) {
      // Caller cancellation already rolls back the cache. A restarted request
      // can reuse pageParam, so late cleanup must not remove its progress.
      if (isStreamingIncrementally && !signal.aborted) {
        deleteProgressCache();
      }
      throw e;
    }

    if (!isStreamingIncrementally) {
      return {
        data: queryResultData,
        meta: queryResultMeta,
        chSql: query,
        window: timeWindow,
        pageParam,
      };
    }

    // Clear out in-progress page and return full page result from cache
    const cachedQueryData = queryClient.getQueryData<TData>(queryKey);
    if (cachedQueryData == null) {
      throw new Error('Data not found in cache');
    }
    const { pages } = cachedQueryData;
    const lastPage = pages[pages.length - 1];

    deleteProgressCache();

    return lastPage;
  } catch (error) {
    if (abortController?.signal.reason === timeoutError && !signal.aborted) {
      if (error === timeoutError) throw error;
      throw Object.assign(timeoutError, { cause: error });
    }
    throw error;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    signal.removeEventListener('abort', forwardAbort);
  }
};

function flattenPages(pages: TQueryFnData[]) {
  return pages.flatMap(p => p.data);
}

function flattenData(data: TData | undefined): TQueryFnData | null {
  if (data == null || data.pages.length === 0) {
    return null;
  }

  return {
    meta: data.pages[0].meta,
    data: flattenPages(data.pages),
    chSql: data.pages[0].chSql,
    window: data.pages[data.pages.length - 1].window,
    pageParam: data.pages[data.pages.length - 1].pageParam,
  };
}

export default function useOffsetPaginatedQuery(
  config: ChartConfigWithOptTimestamp,
  {
    isLive,
    enabled = true,
    queryKeyPrefix = '',
    enableSmallFirstWindow,
    reconnectExternallyOwned = false,
  }: {
    isLive?: boolean;
    enabled?: boolean;
    queryKeyPrefix?: string;
    enableSmallFirstWindow?: boolean;
    // Only rolling search owns reconnect recovery by advancing its window.
    reconnectExternallyOwned?: boolean;
  } = {},
) {
  const { data: meData, isLoading: isLoadingMe } = api.useMe();
  const key = queryKeyFn(queryKeyPrefix, config, meData?.team?.queryTimeout);
  const queryClient = useQueryClient();
  const metadata = useMetadataWithSettings();
  const matchedQueries = queryClient.getQueriesData<TData>({
    queryKey: [queryKeyPrefix, omit(config, ['dateRange'])],
  });
  // TODO: Check that the time ranges overlap
  const hasPreviousQueries =
    matchedQueries.filter(([_, data]) => data != null).length > 0;

  const windowDurationsSeconds = DEFAULT_TIME_WINDOWS_SECONDS.slice();
  if (enableSmallFirstWindow) {
    windowDurationsSeconds.unshift(ONE_MIN_WINDOW);
  }

  const builderConfig = isBuilderChartConfig(config) ? config : undefined;
  const { data: mvOptimizationData, isLoading: isLoadingMVOptimization } =
    useMVOptimizationExplanation(builderConfig, {
      enabled: !!enabled && !!builderConfig,
      placeholderData: undefined,
    });

  const { data: source, isLoading: isSourceLoading } = useSource({
    id: config.source,
  });

  const queryEnabled =
    enabled && !isLoadingMe && !isLoadingMVOptimization && !isSourceLoading;
  const queryOptions = {
    queryKey: key,
    initialPageParam: { windowIndex: 0, offset: 0 } as TPageParam,
    getNextPageParam: (lastPage: TQueryFnData) =>
      getNextPageParam(lastPage, config, windowDurationsSeconds),
    staleTime: Infinity, // TODO: Pick a correct time
    meta: {
      queryClient,
      hasPreviousQueries,
      windowDurationsSeconds,
      metadata,
      optimizedConfig: mvOptimizationData?.optimizedConfig,
      source,
    } satisfies QueryMeta,
    queryFn,
    // Commit pages and their actual cursors together. A failed or canceled
    // refetch leaves both the previous pages and unread cursor intact.
    structuralSharing: (oldData: unknown, newData: unknown) => {
      const result = newData as TData;
      return replaceEqualDeep(oldData, {
        ...result,
        pageParams: result.pages.map(
          (page, index) => page.pageParam ?? result.pageParams[index],
        ),
      });
    },
    gcTime: isLive ? ms('30s') : ms('5m'), // more aggressive gc for live data, since it can end up holding lots of data
    retry: 1,
    maxPages: isLive ? 5 : undefined, // Limit number of pages kept in cache for live data
  };
  const queryResult = useInfiniteQuery<
    TQueryFnData,
    Error | ClickHouseQueryError,
    TData,
    TQueryKey,
    TPageParam
  >({
    ...queryOptions,
    placeholderData: (prev: TData | undefined) => {
      // Only preserve previous query in live mode
      return isLive ? prev : undefined;
    },
    enabled: queryEnabled,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isError,
    error,
    isLoading,
    refetch,
  } = queryResult;
  const committedOptions = useRef(queryOptions);
  useLayoutEffect(() => {
    committedOptions.current = queryOptions;
  });

  const reconnectQuery = queryClient.getQueryCache().find({
    queryKey: key,
    exact: true,
  });
  const lastOnline = useRef(onlineManager.isOnline());
  useLayoutEffect(() => {
    const missedReconnect = !lastOnline.current && onlineManager.isOnline();
    lastOnline.current = onlineManager.isOnline();
    if (!queryEnabled || reconnectExternallyOwned || !reconnectQuery) return;
    let groups = reconnectGroups.get(queryClient);
    if (!groups) {
      groups = new Map();
      reconnectGroups.set(queryClient, groups);
    }
    const existing = groups.get(reconnectQuery);
    const group: ReconnectGroup = existing ?? {
      owners: new Set(),
      generation: 0,
      onOnline: () => undefined,
      unsubscribe: () => undefined,
    };
    const owner: ReconnectOwner = {
      refresh: () =>
        queryClient.fetchInfiniteQuery({
          ...committedOptions.current,
          staleTime: 0,
        }),
      observeOnline: online => {
        lastOnline.current = online;
      },
    };
    group.owners.add(owner);
    if (!existing) {
      groups.set(reconnectQuery, group);
      group.onOnline = isOnline => {
        for (const current of group.owners) current.observeOnline(isOnline);
        const generation = ++group.generation;
        if (!isOnline) return;
        const filter = { queryKey: reconnectQuery.queryKey, exact: true };
        // Revert unfinished progress once for the shared Query. Resolve the
        // owner after cancellation; a surviving view can inherit this work.
        void queryClient.cancelQueries(filter, { revert: true }).then(() => {
          if (group.generation !== generation || !onlineManager.isOnline())
            return;
          const currentOwner = group.owners.values().next().value;
          if (!currentOwner) return;
          // Pagination can restart while cancellation settles. Cancel and fetch
          // together, before any other reconnect generation can interleave.
          void queryClient.cancelQueries(filter, { revert: true });
          return currentOwner.refresh().catch(() => undefined);
        });
      };
      group.unsubscribe = onlineManager.subscribe(group.onOnline);
      if (missedReconnect) group.onOnline(true);
    }
    return () => {
      group.owners.delete(owner);
      lastOnline.current = onlineManager.isOnline();
      if (group.owners.size === 0) {
        ++group.generation;
        group.unsubscribe();
        groups.delete(reconnectQuery);
      }
    };
  }, [queryEnabled, reconnectExternallyOwned, reconnectQuery, queryClient]);

  const paginationOwner = useMemo(
    () => ({ query: reconnectQuery, enabled: queryEnabled }),
    [reconnectQuery, queryEnabled],
  );
  const committedPaginationOwnerRef = useRef<object | undefined>(undefined);
  const committedResultRef = useRef(queryResult);
  useLayoutEffect(() => {
    committedResultRef.current = queryResult;
  });
  useLayoutEffect(() => {
    committedPaginationOwnerRef.current = queryEnabled
      ? paginationOwner
      : undefined;
    return () => {
      committedPaginationOwnerRef.current = undefined;
    };
  }, [paginationOwner, queryEnabled]);
  const fetchNextPageAfterRecovery: typeof fetchNextPage = useCallback(
    async options => {
      const ownsQuery = () =>
        committedPaginationOwnerRef.current === paginationOwner;
      if (!ownsQuery()) return committedResultRef.current;
      const failedRefetch =
        reconnectQuery?.state.status === 'error' &&
        reconnectQuery.state.data != null &&
        !reconnectQuery.state.fetchMeta?.fetchMore;
      if (failedRefetch) {
        if (!isTransientQueryError(reconnectQuery.state.error))
          return committedResultRef.current;
        // A numerical offset cannot name unread rows after ingestion changes the
        // result order. Revalidate atomically from newest before continuing;
        // another failure leaves the old pages and cursors untouched.
        const refreshed = await refetch({ cancelRefetch: false });
        if (refreshed.isError || !ownsQuery())
          return committedResultRef.current;
        return fetchNextPage({ ...options, cancelRefetch: false });
      }
      return fetchNextPage(options);
    },
    [paginationOwner, reconnectQuery, refetch, fetchNextPage],
  );

  const flattenedData = useMemo(() => flattenData(data), [data]);

  return {
    isError,
    error,
    data: flattenedData,
    fetchNextPage: fetchNextPageAfterRecovery,
    hasNextPage,
    isFetching: isFetching || isLoadingMe || isLoadingMVOptimization,
    isLoading: isLoading || isLoadingMe || isLoadingMVOptimization,
  };
}
