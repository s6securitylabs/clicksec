import type { MeApiResponse } from '@hyperdx/common-utils/dist/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';

import api, { hdxServer } from '@/api';
import {
  useRetentionCommands,
  useRetentionJob,
  useRetentionJobs,
} from '@/governance/retentionApi';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { retentionJobFixture } from '@/testUtils/retentionFixtures';
import { usePermissions } from '@/usePermissions';

const mockJson = jest.fn<Promise<unknown>, []>();
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useMe: jest.fn() },
  hdxServer: jest.fn(() => ({ json: () => mockJson() })),
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
const me: MeApiResponse = {
  id: 'owned-user',
  name: 'Owner',
  email: 'owner@example.test',
  createdAt: '2026-10-06T12:00:00.000Z',
  accessKey: '',
  role: 'owner',
  permissions: ['governance:manage'],
  team: { id: 'owned-team', name: 'Owned team', apiKey: '' },
  aiAssistantEnabled: false,
};
let client: QueryClient;
beforeEach(() => {
  jest.clearAllMocks();
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: 3, gcTime: 0 },
    },
  });
  jest.mocked(api.useMe).mockReturnValue(queryTestResult(me));
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', isLoading: false, can: () => true });
});
afterEach(() => client.clear());
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

it('keys reads by team, user, role and permissions and disables cached reads after permission loss', async () => {
  mockJson.mockResolvedValue({ jobs: [retentionJobFixture()] });
  const { result, rerender, unmount } = renderHook(
    () => useRetentionJobs(true),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(client.getQueryCache().getAll()[0].queryKey).toEqual([
    'governance',
    'retention-jobs',
    me.team.id,
    me.id,
    'owner',
    ['governance:manage'],
  ]);
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult({ ...me, role: 'viewer', permissions: [] }),
    );
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', isLoading: false, can: () => false });
  rerender();
  expect(result.current.data).toBeUndefined();
  expect(hdxServer).toHaveBeenCalledTimes(1);
  unmount();
});

it('sends the reviewed versions and reasons with every mutation retry disabled', async () => {
  mockJson.mockResolvedValue(retentionJobFixture());
  const { result, unmount } = renderHook(useRetentionCommands, { wrapper });
  await act(async () => {
    await result.current.run.mutateAsync({
      expectedVersion: 7,
      reason: '  Approved retention  ',
    });
    await result.current.reconcile.mutateAsync({
      jobId: retentionJobFixture().jobId,
      expectedVersion: 3,
      reason: 'Observed submitted deletion',
    });
    await result.current.cancel.mutateAsync({
      jobId: retentionJobFixture().jobId,
      expectedVersion: 3,
      reason: '  Stop after original requests drain  ',
    });
  });
  expect(jest.mocked(hdxServer).mock.calls).toEqual([
    [
      'governance/retention-jobs',
      {
        method: 'POST',
        json: { expectedVersion: 7, reason: 'Approved retention' },
        retry: 0,
      },
    ],
    [
      `governance/retention-jobs/${retentionJobFixture().jobId}/reconcile`,
      {
        method: 'POST',
        json: { expectedVersion: 3, reason: 'Observed submitted deletion' },
        retry: 0,
      },
    ],
    [
      `governance/retention-jobs/${retentionJobFixture().jobId}/cancel`,
      {
        method: 'POST',
        json: {
          expectedVersion: 3,
          reason: 'Stop after original requests drain',
        },
        retry: 0,
      },
    ],
  ]);
  mockJson.mockRejectedValueOnce(new Error('Acknowledgement unavailable'));
  await act(async () => {
    await expect(
      result.current.run.mutateAsync({
        expectedVersion: 7,
        reason: 'Approved retention',
      }),
    ).rejects.toThrow('Acknowledgement unavailable');
  });
  expect(hdxServer).toHaveBeenCalledTimes(4);
  mockJson.mockRejectedValueOnce(new Error('Original storage unavailable'));
  await act(async () => {
    await expect(
      result.current.cancel.mutateAsync({
        jobId: retentionJobFixture().jobId,
        expectedVersion: 3,
        reason: 'Stop after original requests drain',
      }),
    ).rejects.toThrow('Original storage unavailable');
  });
  expect(hdxServer).toHaveBeenCalledTimes(5);
  unmount();
});

it.each(['complete', 'cancelled'] as const)(
  'polls pending receipts every two seconds and stops after observed %s',
  async status => {
    jest.useFakeTimers();
    try {
      mockJson
        .mockResolvedValueOnce({ jobs: [retentionJobFixture()] })
        .mockResolvedValue({
          jobs: [retentionJobFixture({ status })],
        });
      const { result, unmount } = renderHook(() => useRetentionJobs(true), {
        wrapper,
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.current.isSuccess).toBe(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1999);
      });
      expect(hdxServer).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      expect(hdxServer).toHaveBeenCalledTimes(2);
      expect(mockJson).toHaveBeenCalledTimes(2);
      expect(client.getQueryCache().getAll()[0].state.error).toBeNull();
      expect(client.getQueryCache().getAll()[0].state.data).toEqual({
        jobs: [retentionJobFixture({ status })],
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4000);
      });
      expect(hdxServer).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  },
);

it('reads a single owned UUID and refuses unauthorized commands locally', async () => {
  const job = retentionJobFixture({ status: 'complete' });
  mockJson.mockResolvedValue(job);
  const read = renderHook(() => useRetentionJob(job.jobId, true), { wrapper });
  await waitFor(() => expect(read.result.current.isSuccess).toBe(true));
  expect(hdxServer).toHaveBeenCalledWith(
    `governance/retention-jobs/${job.jobId}`,
    { retry: 0 },
  );
  read.unmount();
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'analyst', isLoading: false, can: () => true });
  const commands = renderHook(useRetentionCommands, { wrapper });
  await act(async () => {
    await expect(
      commands.result.current.run.mutateAsync({
        expectedVersion: 7,
        reason: 'Disallowed role',
      }),
    ).rejects.toThrow('Administrator or owner');
    await expect(
      commands.result.current.cancel.mutateAsync({
        jobId: job.jobId,
        expectedVersion: 3,
        reason: 'Disallowed role',
      }),
    ).rejects.toThrow('Administrator or owner');
  });
  expect(hdxServer).toHaveBeenCalledTimes(1);
  commands.unmount();
});
