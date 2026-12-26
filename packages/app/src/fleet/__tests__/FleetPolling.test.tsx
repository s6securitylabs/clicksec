import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';

import { createFleetApi } from '@/fleet/api';

describe('live fleet evidence', () => {
  it('refreshes an open inventory without a manual action', async () => {
    jest.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const server = jest.fn();
    let observations = 0;
    server.mockImplementation(() => ({
      json: async () => ({
        data: [],
        page: { nextCursor: `observation-${++observations}` },
      }),
    }));
    const fleet = createFleetApi(server);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result, unmount } = renderHook(() => fleet.useFleetAgents(null), {
      wrapper,
    });
    try {
      await waitFor(() =>
        expect(result.current.data?.page.nextCursor).toBe('observation-1'),
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      await waitFor(() =>
        expect(result.current.data?.page.nextCursor).toBe('observation-2'),
      );
    } finally {
      unmount();
      queryClient.clear();
      jest.useRealTimers();
    }
  });
});
