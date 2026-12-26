import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';

import { getClickhouseClient } from '@/clickhouse';
import useOffsetPaginatedQuery from '@/hooks/useOffsetPaginatedQuery';
import { isTransientQueryError } from '@/utils/isTransientQueryError';

// This component fixture runs the production hook, renderer and browser client.
// The runner supplies synthetic identity/source bootstrap through build aliases.
const bootstrap = (window as any).fixture;
const client = new QueryClient();
function Fixture() {
  const [predicate, setPredicate] = useState(bootstrap.where);
  const [live, setLive] = useState(true);
  const query = useOffsetPaginatedQuery(
    {
      ...bootstrap,
      where: predicate,
      dateRange: bootstrap.dateRange.map((date: string) => new Date(date)),
    },
    { isLive: live, enableSmallFirstWindow: true },
  );
  const cache = client
    .getQueryCache()
    .findAll({ predicate: item => item.getObserversCount() > 0 })[0];
  // The runner calls these. They always see the newest state.
  useEffect(() => {
    (window as any).proof = {
      autocomplete: async () => {
        const response = await getClickhouseClient().query({
          query: 'SELECT {term:String} AS autocomplete',
          query_params: { term: 'a'.repeat(5000) },
          connectionId: bootstrap.connection,
          format: 'JSONEachRow',
        });
        return response.json();
      },
      probe: async (sql: string) => {
        try {
          await getClickhouseClient().query({
            query: sql,
            connectionId: bootstrap.connection,
          });
          return { error: false, transient: false };
        } catch (error) {
          return { error: true, transient: isTransientQueryError(error) };
        }
      },
      next: () => query.fetchNextPage(),
      online: (value: boolean) => onlineManager.setOnline(value),
      predicate: setPredicate,
      live: setLive,
      state: () => ({
        fetching: query.isFetching,
        error: query.isError,
        transient: isTransientQueryError(query.error),
        rows: query.data?.data,
        params: (cache?.state.data as any)?.pageParams,
        meta: query.data?.meta,
      }),
    };
  }, [query, cache]);
  return (
    <main>
      <h1>Query recovery component fixture</h1>
      <pre data-testid="rows">{JSON.stringify(query.data?.data ?? [])}</pre>
      <p>{query.isFetching ? 'Fetching' : query.isError ? 'Error' : 'Ready'}</p>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <Fixture />
  </QueryClientProvider>,
);
