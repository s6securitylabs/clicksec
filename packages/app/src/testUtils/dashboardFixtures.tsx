import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { hdxServer } from '@/api';
import type { Dashboard } from '@/dashboard';

export const originalDashboard: Dashboard = {
  id: 'existing',
  name: 'Original dashboard',
  tiles: [],
  tags: [],
};

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function dashboardResponse<T>(promise: Promise<T>) {
  return { json: () => promise } as ReturnType<typeof hdxServer>;
}

export function setupDashboards(dashboards = [originalDashboard]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(['dashboards'], dashboards);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}
