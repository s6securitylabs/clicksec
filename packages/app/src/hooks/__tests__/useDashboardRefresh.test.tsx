import { Granularity } from '@hyperdx/common-utils/dist/core/utils';
import { act, cleanup, renderHook } from '@testing-library/react';

import { useDashboardRefresh } from '@/hooks/useDashboardRefresh';

type RefreshProps = Parameters<typeof useDashboardRefresh>[0];
const now = new Date('2026-10-08T12:00:00.000Z');
let visibility: DocumentVisibilityState;

function advanceTime(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function mountRefresh(overrides: Partial<RefreshProps> = {}) {
  const onTimeRangeSelect = jest.fn();
  const props: RefreshProps = {
    searchedTimeRange: [new Date(now.getTime() - 15 * 60000), now],
    onTimeRangeSelect,
    isLive: false,
    ...overrides,
  };
  return {
    ...renderHook(useDashboardRefresh, { initialProps: props }),
    props,
    onTimeRangeSelect,
  };
}

beforeEach(() => {
  jest.useFakeTimers({ now });
  visibility = 'visible';
  // Exercise Mantine's real visibility hook through browser events.
  jest
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => visibility);
});

afterEach(() => {
  cleanup();
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('manually rolls the selected duration to now and releases the one-second cooldown', () => {
  const oldEnd = new Date(now.getTime() - 2 * 3600000);
  const { result, onTimeRangeSelect } = mountRefresh({
    searchedTimeRange: [new Date(oldEnd.getTime() - 900499), oldEnd],
  });
  advanceTime(5000);
  act(() => result.current.refresh());
  const end = new Date(now.getTime() + 5000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  expect(onTimeRangeSelect).toHaveBeenLastCalledWith(
    new Date(end.getTime() - 900000),
    end,
  );
  expect(result.current.manualRefreshCooloff).toBe(true);
  advanceTime(999);
  expect(result.current.manualRefreshCooloff).toBe(true);
  advanceTime(1);
  expect(result.current.manualRefreshCooloff).toBe(false);
  advanceTime(60000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
});

it.each([
  [15 * 60000, Granularity.FifteenSecond, 15000],
  [60 * 60000, Granularity.OneMinute, 60000],
] as const)(
  'uses real granularity for a %i-ms rolling window (%s cadence)',
  (duration, granularity, cadence) => {
    const { result, onTimeRangeSelect } = mountRefresh({
      searchedTimeRange: [new Date(now.getTime() - duration), now],
      isLive: true,
    });
    expect(result.current.granularityOverride).toBe(granularity);
    expect(result.current.isRefreshEnabled).toBe(true);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(cadence - 1);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(1);
    const end = new Date(now.getTime() + cadence);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    expect(onTimeRangeSelect).toHaveBeenLastCalledWith(
      new Date(end.getTime() - duration),
      end,
    );
    advanceTime(cadence);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  },
);

it.each(['hidden', 'live off'] as const)(
  'does not auto-refresh when mounted with %s',
  condition => {
    if (condition === 'hidden') visibility = 'hidden';
    const { result, onTimeRangeSelect } = mountRefresh({
      isLive: condition === 'hidden',
    });
    expect(result.current.isRefreshEnabled).toBe(false);
    advanceTime(60000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
  },
);

it('pauses while hidden and resumes at the real cadence when visible again', () => {
  const { result, onTimeRangeSelect } = mountRefresh({ isLive: true });
  advanceTime(15000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  setVisibility('hidden');
  expect(result.current.isRefreshEnabled).toBe(false);
  advanceTime(60000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  setVisibility('visible');
  expect(result.current.isRefreshEnabled).toBe(true);
  advanceTime(14999);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  advanceTime(1);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
});

it('stops Live polling when disabled and restarts without an immediate extra refresh', () => {
  const { props, rerender, result, onTimeRangeSelect } = mountRefresh({
    isLive: true,
  });
  advanceTime(15000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  rerender({ ...props, isLive: false });
  expect(result.current.isRefreshEnabled).toBe(false);
  advanceTime(60000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  rerender(props);
  advanceTime(14999);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  advanceTime(1);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
});

it('replaces the cadence and rolling range after a time-window change', () => {
  const { props, rerender, result, onTimeRangeSelect } = mountRefresh({
    isLive: true,
  });
  advanceTime(5000);
  const duration = 60 * 60000;
  rerender({
    ...props,
    searchedTimeRange: [new Date(now.getTime() - duration), now],
  });
  expect(result.current.granularityOverride).toBe(Granularity.OneMinute);
  advanceTime(59999);
  expect(onTimeRangeSelect).not.toHaveBeenCalled();
  advanceTime(1);
  const end = new Date(now.getTime() + 65000);
  expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  expect(onTimeRangeSelect).toHaveBeenLastCalledWith(
    new Date(end.getTime() - duration),
    end,
  );
});

it('clears its Live interval when unmounted', () => {
  const { unmount, onTimeRangeSelect } = mountRefresh({ isLive: true });
  advanceTime(5000);
  unmount();
  expect(jest.getTimerCount()).toBe(0);
  advanceTime(60000);
  setVisibility('hidden');
  setVisibility('visible');
  expect(onTimeRangeSelect).not.toHaveBeenCalled();
});
