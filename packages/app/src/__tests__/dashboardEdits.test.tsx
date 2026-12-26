import { notifications } from '@mantine/notifications';
import { act, renderHook, waitFor } from '@testing-library/react';

import { hdxServer } from '@/api';
import { type Dashboard, useDashboard, useUpdateDashboard } from '@/dashboard';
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
  jest.mocked(notifications.show).mockClear();
});

it.each(['success', 'failure'] as const)(
  'refuses an overlapping page edit and releases the guard after write %s',
  async outcome => {
    const write = deferred<Dashboard>();
    const reload = deferred<Dashboard[]>();
    let writes = 0;
    jest.mocked(hdxServer).mockImplementation((_path, options) => {
      if (!options?.method) return response(reload.promise);
      return response(
        ++writes === 1
          ? write.promise
          : Promise.resolve({
              ...original,
              ...(options.json as Partial<Dashboard>),
            }),
      );
    });
    const { queryClient, wrapper } = setup();
    const { result, unmount } = renderHook(
      () => useDashboard({ dashboardId: original.id }),
      { wrapper },
    );
    const onSuccess = jest.fn();
    const onError = jest.fn();
    const overlapError = jest.fn();
    const renamed = { ...original, name: 'Renamed dashboard' };
    try {
      act(() => {
        result.current.setDashboard(renamed, onSuccess, onError);
        result.current.setDashboard(
          { ...original, tags: ['security'] },
          undefined,
          overlapError,
        );
      });
      await waitFor(() => expect(writes).toBe(1));
      expect(result.current.isSetting).toBe(true);
      expect(overlapError).toHaveBeenCalledTimes(1);
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Dashboard is saving' }),
      );
      await act(async () => {
        if (outcome === 'success') write.resolve(renamed);
        else write.reject(new Error('Write failed'));
      });
      await waitFor(() => expect(result.current.isSetting).toBe(false));
      expect(onSuccess).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
      expect(onError).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
      const latest = outcome === 'success' ? renamed : original;
      expect(result.current.dashboard).toEqual(latest);
      act(() => {
        result.current.setDashboard({ ...latest, tags: ['security'] });
      });
      await waitFor(() => {
        expect(writes).toBe(2);
        expect(result.current.isSetting).toBe(false);
        expect(result.current.dashboard).toEqual({
          ...latest,
          tags: ['security'],
        });
      });
    } finally {
      unmount();
      queryClient.clear();
    }
  },
);

it('refuses a confirmation that retained a snapshot from before a completed save', async () => {
  const reload = deferred<Dashboard[]>();
  const renamed = { ...original, name: 'Renamed dashboard' };
  let writes = 0;
  jest.mocked(hdxServer).mockImplementation((_path, options) => {
    if (!options?.method) return response(reload.promise);
    writes++;
    return response(
      Promise.resolve({ ...original, ...(options.json as Partial<Dashboard>) }),
    );
  });
  const { queryClient, wrapper } = setup();
  const { result, unmount } = renderHook(
    () => useDashboard({ dashboardId: original.id }),
    { wrapper },
  );
  const staleConfirmation = result.current.setDashboard;
  const onError = jest.fn();
  try {
    act(() => result.current.setDashboard(renamed));
    await waitFor(() => expect(result.current.dashboard).toEqual(renamed));
    await waitFor(() => expect(result.current.isSetting).toBe(false));
    act(() => {
      staleConfirmation(
        { ...original, tags: ['security'] },
        undefined,
        onError,
      );
    });
    expect(writes).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Dashboard has changed' }),
    );
    act(() => result.current.setDashboard({ ...renamed, tags: ['security'] }));
    await waitFor(() => {
      expect(writes).toBe(2);
      expect(result.current.dashboard).toEqual({
        ...renamed,
        tags: ['security'],
      });
    });
  } finally {
    unmount();
    queryClient.clear();
  }
});

it('keeps pending writes and their completion callbacks scoped to the dashboard across navigation', async () => {
  const other = { ...original, id: 'other', name: 'Other dashboard' };
  const savedA = { ...original, name: 'Saved A' };
  const savedB = { ...other, name: 'Saved B' };
  const writeA = deferred<Dashboard>();
  const writeB = deferred<Dashboard>();
  const reload = deferred<Dashboard[]>();
  jest
    .mocked(hdxServer)
    .mockImplementation((path, options) =>
      response<Dashboard | Dashboard[]>(
        !options?.method
          ? reload.promise
          : path === `dashboards/${original.id}`
            ? writeA.promise
            : writeB.promise,
      ),
    );
  const { queryClient, wrapper } = setup([original, other]);
  const { result, rerender, unmount } = renderHook(
    ({ id }) => useDashboard({ dashboardId: id }),
    { wrapper, initialProps: { id: original.id } },
  );
  const onSuccessA = jest.fn();
  const onSuccessB = jest.fn();
  try {
    act(() => result.current.setDashboard(savedA, onSuccessA));
    await waitFor(() => expect(result.current.isSetting).toBe(true));
    rerender({ id: other.id });
    expect(result.current.isSetting).toBe(false);
    act(() => result.current.setDashboard(savedB, onSuccessB));
    await waitFor(() => {
      expect(hdxServer).toHaveBeenCalledWith(
        `dashboards/${other.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      );
    });
    await act(async () => writeB.resolve(savedB));
    await waitFor(() => {
      expect(result.current.isSetting).toBe(false);
      expect(onSuccessB).toHaveBeenCalledTimes(1);
    });
    expect(onSuccessA).not.toHaveBeenCalled();
    rerender({ id: original.id });
    expect(result.current.isSetting).toBe(true);
    await act(async () => writeA.resolve(savedA));
    await waitFor(() => {
      expect(result.current.isSetting).toBe(false);
      expect(onSuccessA).toHaveBeenCalledTimes(1);
    });
    expect(queryClient.getQueryData(['dashboards'])).toEqual([savedA, savedB]);
  } finally {
    unmount();
    queryClient.clear();
  }
});

it.each(['page', 'mutation'] as const)(
  'tracks a pending %s write across unmount/remount and other hook consumers',
  async consumer => {
    const other = { ...original, id: 'other' };
    const saved = { ...original, name: 'Saved' };
    const write = deferred<Dashboard>();
    const reload = deferred<Dashboard[]>();
    let writes = 0;
    jest.mocked(hdxServer).mockImplementation((_path, options) => {
      if (!options?.method) return response(reload.promise);
      writes++;
      return response(write.promise);
    });
    const { queryClient, wrapper } = setup([original, other]);
    const first = renderHook(
      () => ({
        page: useDashboard({ dashboardId: original.id }),
        mutation: useUpdateDashboard(),
      }),
      { wrapper },
    );
    act(() => {
      if (consumer === 'page') first.result.current.page.setDashboard(saved);
      else first.result.current.mutation.mutate(saved);
    });
    await waitFor(() => expect(writes).toBe(1));
    first.unmount();
    const remounted = renderHook(
      () => ({
        page: useDashboard({ dashboardId: original.id }),
        other: useDashboard({ dashboardId: other.id }),
      }),
      { wrapper },
    );
    const observer = renderHook(
      () => useDashboard({ dashboardId: original.id }),
      { wrapper },
    );
    const onError = jest.fn();
    try {
      expect(remounted.result.current.page.isSetting).toBe(true);
      expect(observer.result.current.isSetting).toBe(true);
      expect(remounted.result.current.other.isSetting).toBe(false);
      act(() => {
        remounted.result.current.page.setDashboard(
          original,
          undefined,
          onError,
        );
        observer.result.current.setDashboard(original, undefined, onError);
      });
      expect(writes).toBe(1);
      expect(onError).toHaveBeenCalledTimes(2);
      await act(async () => write.resolve(saved));
      await waitFor(() => {
        expect(remounted.result.current.page.isSetting).toBe(false);
        expect(observer.result.current.isSetting).toBe(false);
        expect(remounted.result.current.page.dashboard).toEqual(saved);
      });
    } finally {
      remounted.unmount();
      observer.unmount();
      queryClient.clear();
    }
  },
);
