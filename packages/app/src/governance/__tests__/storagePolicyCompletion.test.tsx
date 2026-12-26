import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';

import { hdxServer } from '@/api';
import { useStoragePolicy } from '@/governance/storageApi';

jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useMe: () => ({
      data: { team: { id: 'owned-team' }, id: 'owner', role: 'owner' },
      isLoading: false,
    }),
  },
  hdxServer: jest.fn(),
}));
const policy = {
  version: 1,
  hotRetentionDays: 30,
  archiveRetentionDays: 1,
  holds: [],
};
function PolicyStatus() {
  const result = useStoragePolicy(true);
  return (
    <output>
      {result.data
        ? result.data.mutation
          ? 'Protected'
          : `Available version ${result.data.version}`
        : 'Loading'}
    </output>
  );
}

it.each([
  { action: 'expire', signal: 'all' },
  { action: 'delete', signal: 'logs' },
])(
  'refreshes a worker-completed $action fence and stops polling after the policy is available',
  async mutation => {
    jest.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const server = jest.mocked(hdxServer);
    const json = jest
      .fn()
      .mockResolvedValueOnce({
        ...policy,
        mutation: {
          ...mutation,
          id: 'owned-job',
          actorId: 'owner',
          startedAt: '2026-10-06T12:00:00Z',
        },
      })
      .mockResolvedValue({ ...policy, version: 2 });
    server.mockReturnValue(
      Object.assign(new Promise<Response>(() => undefined), {
        json,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        text: () => Promise.resolve(''),
      }),
    );
    const view = render(
      <QueryClientProvider client={client}>
        <PolicyStatus />
      </QueryClientProvider>,
    );
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(20);
      });
      expect(screen.getByText('Protected')).toBeInTheDocument();
      expect(json).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2000);
      });
      expect(screen.getByText('Available version 2')).toBeInTheDocument();
      expect(json).toHaveBeenCalledTimes(2);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6000);
      });
      expect(json).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      client.clear();
      server.mockReset();
      jest.useRealTimers();
    }
  },
);
