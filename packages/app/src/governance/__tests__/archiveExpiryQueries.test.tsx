import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';

import api, { hdxServer } from '@/api';
import {
  useArchiveExpiryAccess,
  useArchiveExpiryCandidates,
  useArchiveExpiryCommands,
  useArchiveExpiryJobs,
} from '@/governance/archiveExpiryApi';
import {
  archiveExpiryCandidateFixture,
  archiveExpiryJobFixture,
} from '@/testUtils/archiveExpiryFixtures';
import { governanceIdentity } from '@/testUtils/governanceFixtures';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

const mockJson = jest.fn<Promise<unknown>, []>();
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useMe: jest.fn() },
  hdxServer: jest.fn(() => ({ json: () => mockJson() })),
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
let client: QueryClient;
beforeEach(() => {
  jest.clearAllMocks();
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: 3, gcTime: 0 },
    },
  });
  jest
    .mocked(api.useMe)
    .mockReturnValue(queryTestResult(governanceIdentity('owner')));
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', isLoading: false, can: () => true });
});
afterEach(() => client.clear());
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

it('reads only the authenticated scope and masks cached archives after role loss', async () => {
  mockJson.mockResolvedValue({ archives: [archiveExpiryCandidateFixture()] });
  const read = renderHook(() => useArchiveExpiryCandidates(true), { wrapper });
  await waitFor(() => expect(read.result.current.isSuccess).toBe(true));
  expect(hdxServer).toHaveBeenCalledWith(
    'governance/archive-expiry-candidates',
    { retry: 0 },
  );
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', isLoading: false, can: () => false });
  read.rerender();
  expect(read.result.current.data).toBeUndefined();
  expect(hdxServer).toHaveBeenCalledTimes(1);
  read.unmount();
});

it.each([403, 404])(
  'clears archive and receipt caches after server denial (%s) while the cached owner remains unchanged',
  async status => {
    mockJson.mockResolvedValue({ jobs: [archiveExpiryJobFixture()] });
    const read = renderHook(
      () => ({
        jobs: useArchiveExpiryJobs(true),
        access: useArchiveExpiryAccess(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(read.result.current.jobs.isSuccess).toBe(true));
    mockJson.mockRejectedValueOnce({ response: { status } });
    await act(async () => {
      await read.result.current.jobs.refetch();
    });
    await waitFor(() => expect(read.result.current.access.allowed).toBe(false));
    expect(read.result.current.jobs.data).toBeUndefined();
    expect(
      client
        .getQueryCache()
        .getAll()
        .some(query =>
          (JSON.stringify(query.state.data) ?? '').includes(
            archiveExpiryJobFixture().manifestId,
          ),
        ),
    ).toBe(false);
    expect(jest.mocked(api.useMe).mock.results[0].value.data.role).toBe(
      'owner',
    );
    read.unmount();
  },
);

it('sends only reviewed public identifiers, versions and trimmed reasons and never retries an unknown mutation', async () => {
  const job = archiveExpiryJobFixture();
  mockJson.mockResolvedValue(job);
  const commands = renderHook(useArchiveExpiryCommands, { wrapper });
  await act(async () => {
    await commands.result.current.run.mutateAsync({
      pipelineId: job.pipelineId,
      manifestId: job.manifestId,
      expectedVersion: 7,
      reason: '  Reviewed expiry  ',
    });
    await commands.result.current.reconcile.mutateAsync({
      jobId: job.jobId,
      expectedVersion: 3,
      reason: 'Observe original receipts',
    });
  });
  expect(jest.mocked(hdxServer).mock.calls).toEqual([
    [
      'governance/archive-expiry-jobs',
      {
        method: 'POST',
        retry: 0,
        json: {
          pipelineId: job.pipelineId,
          manifestId: job.manifestId,
          expectedVersion: 7,
          reason: 'Reviewed expiry',
        },
      },
    ],
    [
      `governance/archive-expiry-jobs/${job.jobId}/reconcile`,
      {
        method: 'POST',
        retry: 0,
        json: { expectedVersion: 3, reason: 'Observe original receipts' },
      },
    ],
  ]);
  mockJson.mockRejectedValueOnce(new Error('Lost acknowledgement'));
  await act(async () => {
    await expect(
      commands.result.current.run.mutateAsync({
        pipelineId: job.pipelineId,
        manifestId: job.manifestId,
        expectedVersion: 7,
        reason: 'Reviewed expiry',
      }),
    ).rejects.toThrow('Lost acknowledgement');
  });
  expect(hdxServer).toHaveBeenCalledTimes(3);
  commands.unmount();
});
