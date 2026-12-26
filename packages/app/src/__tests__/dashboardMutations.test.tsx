import { act, renderHook, waitFor } from '@testing-library/react';

import { hdxServer } from '@/api';
import {
  type Dashboard,
  useCreateDashboard,
  useDashboards,
  useUpdateDashboard,
} from '@/dashboard';
import {
  dashboardResponse as response,
  deferred,
  originalDashboard as original,
  setupDashboards as setup,
} from '@/testUtils/dashboardFixtures';

jest.mock('../config', () => ({ IS_LOCAL_MODE: false }));
jest.mock('../api', () => ({ hdxServer: jest.fn() }));
jest.mock('@mantine/notifications', () => ({
  notifications: { show: jest.fn() },
}));
jest.mock('nuqs', () => ({
  parseAsJson: jest.fn(),
  useQueryState: jest.fn(() => [null, jest.fn()]),
}));
jest.mock('@/utils', () => ({ hashCode: jest.fn(() => 0) }));

beforeEach(() => {
  jest.mocked(hdxServer).mockReset();
});

describe.each(['pending', 'failed'] as const)(
  'with a %s follow-up read',
  read => {
    it.each(['create', 'update'] as const)(
      '%s publishes the authoritative saved response before reporting success',
      async operation => {
        const saved = {
          ...original,
          id: operation === 'create' ? 'created' : original.id,
          name: 'Canonical saved name',
        };
        const expected = operation === 'create' ? [original, saved] : [saved];
        const reload = deferred<Dashboard[]>();
        jest.mocked(hdxServer).mockImplementation((path, options) => {
          if (options?.method) return response(Promise.resolve(saved));
          expect(path).toBe('dashboards');
          return response(reload.promise);
        });
        const { queryClient, wrapper } = setup();
        const { result, unmount } = renderHook(
          () => ({
            dashboards: useDashboards(),
            create: useCreateDashboard(),
            update: useUpdateDashboard(),
          }),
          { wrapper },
        );
        const onSuccess = jest.fn(() => {
          expect(queryClient.getQueryData(['dashboards'])).toEqual(expected);
        });
        try {
          act(() => {
            if (operation === 'create') {
              result.current.create.mutate(
                { name: 'Submitted name', tiles: [], tags: [] },
                { onSuccess },
              );
            } else {
              result.current.update.mutate(
                { id: original.id, name: 'Submitted name' },
                { onSuccess },
              );
            }
          });
          // A successful write must complete even while the list read is stalled.
          await waitFor(() => {
            expect(onSuccess).toHaveBeenCalledTimes(1);
            expect(result.current[operation].isSuccess).toBe(true);
            expect(result.current.dashboards.data).toEqual(expected);
            expect(result.current.dashboards.isFetching).toBe(true);
          });
          await act(async () => {
            if (read === 'failed') {
              reload.reject(new Error('List temporarily unavailable'));
            } else {
              reload.resolve(expected);
            }
          });
          await waitFor(() => {
            expect(result.current.dashboards.isFetching).toBe(false);
            expect(result.current.dashboards.isError).toBe(read === 'failed');
          });
          expect(result.current.dashboards.data).toEqual(expected);
          expect(result.current[operation].isSuccess).toBe(true);
        } finally {
          unmount();
          queryClient.clear();
        }
      },
    );
  },
);

it('cancels a pre-save list read so its late response cannot undo the saved dashboard', async () => {
  const saved = { ...original, name: 'Saved name' };
  const oldRead = deferred<Dashboard[]>();
  const newRead = deferred<Dashboard[]>();
  let reads = 0;
  let oldSignal: AbortSignal | undefined;
  const aborted = jest.fn();
  jest.mocked(hdxServer).mockImplementation((_path, options) => {
    if (options?.method) return response(Promise.resolve(saved));
    if (++reads === 1) {
      oldSignal = options?.signal as AbortSignal;
      oldSignal.addEventListener('abort', aborted);
      return response(oldRead.promise);
    }
    return response(newRead.promise);
  });
  const { queryClient, wrapper } = setup();
  const { result, unmount } = renderHook(
    () => ({ dashboards: useDashboards(), update: useUpdateDashboard() }),
    { wrapper },
  );
  try {
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ['dashboards'] });
    });
    await waitFor(() => expect(reads).toBe(1));
    act(() => result.current.update.mutate(saved));
    await waitFor(() => {
      expect(result.current.update.isSuccess).toBe(true);
      expect(reads).toBe(2);
    });
    expect(oldSignal?.aborted).toBe(true);
    expect(aborted).toHaveBeenCalledTimes(1);
    await act(async () => oldRead.resolve([original]));
    expect(queryClient.getQueryData(['dashboards'])).toEqual([saved]);
    await act(async () => newRead.resolve([saved]));
    await waitFor(() =>
      expect(result.current.dashboards.isFetching).toBe(false),
    );
    expect(result.current.dashboards.data).toEqual([saved]);
  } finally {
    unmount();
    queryClient.clear();
  }
});

it.each([undefined, 2])(
  'uses submitted revision %s or the current cache revision, without writable metadata',
  async submittedRevision => {
    const cached = { ...original, revision: 4 };
    const saved = { ...cached, revision: 5, name: 'Renamed' };
    jest.mocked(hdxServer).mockReturnValue(response(Promise.resolve(saved)));
    const { queryClient, wrapper } = setup([cached]);
    const { result, unmount } = renderHook(() => useUpdateDashboard(), {
      wrapper,
    });
    try {
      await act(async () => {
        await result.current.mutateAsync({
          ...(submittedRevision == null ? { id: original.id } : original),
          name: 'Renamed',
          revision: submittedRevision,
          updatedAt: 'old timestamp',
          createdBy: { email: 'author@example.com' },
          provisioned: true,
          ...{ __v: 99, _id: original.id, team: 'not writable' },
        });
      });
      expect(hdxServer).toHaveBeenCalledWith(`dashboards/${original.id}`, {
        method: 'PATCH',
        json: {
          name: 'Renamed',
          ...(submittedRevision == null ? {} : { tiles: [], tags: [] }),
          expectedRevision: submittedRevision ?? cached.revision,
        },
      });
    } finally {
      unmount();
      queryClient.clear();
    }
  },
);

it('keeps the latest cached dashboard when a stale submitted revision conflicts', async () => {
  const latest = { ...original, revision: 2, name: 'Latest save' };
  const conflict = new Error('Dashboard has changed');
  jest
    .mocked(hdxServer)
    .mockImplementation(() => response(Promise.reject(conflict)));
  const { queryClient, wrapper } = setup([latest]);
  const { result, unmount } = renderHook(() => useUpdateDashboard(), {
    wrapper,
  });
  try {
    await act(async () => {
      await expect(
        result.current.mutateAsync({ ...original, revision: 1 }),
      ).rejects.toBe(conflict);
    });
    expect(hdxServer).toHaveBeenCalledWith(`dashboards/${original.id}`, {
      method: 'PATCH',
      json: { name: original.name, tiles: [], tags: [], expectedRevision: 1 },
    });
    expect(queryClient.getQueryData(['dashboards'])).toEqual([latest]);
  } finally {
    unmount();
    queryClient.clear();
  }
});

it('refreshes the cached revision after HTTP 409 without holding the mutation open or overwriting the draft', async () => {
  const cached = { ...original, revision: 1 };
  const draft = { ...cached, name: 'Unsaved draft' };
  const latest = { ...original, revision: 2, name: 'Another tab saved this' };
  const saved = { ...latest, revision: 3, tags: ['retried'] };
  const reload = deferred<Dashboard[]>();
  const conflict = Object.assign(new Error('Dashboard has changed'), {
    response: { status: 409 },
  });
  let writes = 0;
  jest.mocked(hdxServer).mockImplementation((_path, options) => {
    if (!options?.method) {
      return response(writes > 1 ? Promise.resolve([saved]) : reload.promise);
    }
    return response(
      ++writes === 1 ? Promise.reject(conflict) : Promise.resolve(saved),
    );
  });
  const { queryClient, wrapper } = setup([cached]);
  const { result, unmount } = renderHook(
    () => ({ dashboards: useDashboards(), update: useUpdateDashboard() }),
    { wrapper },
  );
  const onError = jest.fn();
  try {
    act(() => result.current.update.mutate(draft, { onError }));
    await waitFor(() => {
      expect(result.current.update.isError).toBe(true);
      expect(result.current.update.isPending).toBe(false);
      expect(result.current.dashboards.isFetching).toBe(true);
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(queryClient.getQueryData(['dashboards'])).toEqual([cached]);
    expect(draft).toEqual({ ...cached, name: 'Unsaved draft' });
    expect(result.current.update.variables).toBe(draft);

    await act(async () => reload.resolve([latest]));
    await waitFor(() => {
      expect(result.current.dashboards.isFetching).toBe(false);
      expect(queryClient.getQueryData(['dashboards'])).toEqual([latest]);
    });
    expect(draft).toEqual({ ...cached, name: 'Unsaved draft' });
    act(() =>
      result.current.update.mutate({ id: original.id, tags: ['retried'] }),
    );
    await waitFor(() => expect(result.current.update.isSuccess).toBe(true));
    expect(hdxServer).toHaveBeenCalledWith(`dashboards/${original.id}`, {
      method: 'PATCH',
      json: { tags: ['retried'], expectedRevision: latest.revision },
    });
    expect(queryClient.getQueryData(['dashboards'])).toEqual([saved]);
  } finally {
    unmount();
    queryClient.clear();
  }
});

it('does not replace a higher cached revision with an out-of-order mutation response', async () => {
  const older = { ...original, revision: 1, name: 'Older save' };
  const newer = { ...original, revision: 2, name: 'Newer save' };
  const first = deferred<Dashboard>();
  const second = deferred<Dashboard>();
  let writes = 0;
  jest
    .mocked(hdxServer)
    .mockImplementation(() =>
      response(++writes === 1 ? first.promise : second.promise),
    );
  const { queryClient, wrapper } = setup([{ ...original, revision: 0 }]);
  const { result, unmount } = renderHook(
    () => ({ first: useUpdateDashboard(), second: useUpdateDashboard() }),
    { wrapper },
  );
  try {
    act(() => {
      result.current.first.mutate({ id: original.id, name: older.name });
      result.current.second.mutate({ id: original.id, name: newer.name });
    });
    await waitFor(() => expect(writes).toBe(2));
    await act(async () => second.resolve(newer));
    await waitFor(() => expect(result.current.second.isSuccess).toBe(true));
    expect(queryClient.getQueryData(['dashboards'])).toEqual([newer]);
    await act(async () => first.resolve(older));
    await waitFor(() => expect(result.current.first.isSuccess).toBe(true));
    expect(queryClient.getQueryData(['dashboards'])).toEqual([newer]);
  } finally {
    unmount();
    queryClient.clear();
  }
});
