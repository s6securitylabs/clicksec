import { act, cleanup, renderHook } from '@testing-library/react';

import { useLiveUpdate } from '@/hooks/useLiveUpdate';

type LiveUpdateProps = Parameters<typeof useLiveUpdate>[0];

// Keep Mantine's visibility/network hooks real: these are browser events, not
// rerenders of mocked hook return values.
let online: boolean;
let visibility: DocumentVisibilityState;

function setOnline(value: boolean) {
  online = value;
  act(() => {
    window.dispatchEvent(new Event(value ? 'online' : 'offline'));
  });
}

function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function advanceTime(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

function mountLiveUpdate(overrides: Partial<LiveUpdateProps> = {}) {
  const onTimeRangeSelect = jest.fn();
  const props: LiveUpdateProps = {
    isLive: true,
    interval: 15 * 60 * 1000,
    refreshFrequency: 1000,
    onTimeRangeSelect,
    pause: false,
    ...overrides,
  };
  return {
    ...renderHook((options: LiveUpdateProps) => useLiveUpdate(options), {
      initialProps: props,
    }),
    props,
    onTimeRangeSelect,
  };
}

describe('useLiveUpdate', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-08T12:00:00Z'));
    online = true;
    visibility = 'visible';
    jest.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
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

  it('polls at the selected frequency using the current rolling time window', () => {
    const { onTimeRangeSelect, props } = mountLiveUpdate();

    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(props.refreshFrequency - 1);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(1);

    const end = new Date();
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    expect(onTimeRangeSelect).toHaveBeenLastCalledWith(
      new Date(end.getTime() - props.interval),
      end,
      null,
    );
    advanceTime(props.refreshFrequency);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('does not poll when mounted offline and refreshes once immediately on reconnect', () => {
    online = false;
    const { onTimeRangeSelect } = mountLiveUpdate();

    advanceTime(5000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    setOnline(true);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(999);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(1);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('stops polling offline and coalesces duplicate reconnect events', () => {
    const { onTimeRangeSelect } = mountLiveUpdate();
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);

    setOnline(false);
    advanceTime(5000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    setOnline(true);
    setOnline(true);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(3);
  });

  it('refreshes immediately after a short disconnect without waiting for a missed tick', () => {
    const { onTimeRangeSelect } = mountLiveUpdate();

    setOnline(false);
    advanceTime(100);
    setOnline(true);

    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  });

  it('does not resume live mode on reconnect when the user has disabled it', () => {
    const { onTimeRangeSelect } = mountLiveUpdate({ isLive: false });

    setOnline(false);
    advanceTime(5000);
    setOnline(true);
    advanceTime(5000);

    expect(onTimeRangeSelect).not.toHaveBeenCalled();
  });

  it('defers reconnect recovery until an in-flight query finishes', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate();

    rerender({ ...props, pause: true });
    setOnline(false);
    advanceTime(3000);
    setOnline(true);
    advanceTime(3000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();

    rerender({ ...props, pause: false });
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    rerender({ ...props, pause: false });
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('does not poll while hidden and refreshes once immediately when visible', () => {
    const { onTimeRangeSelect } = mountLiveUpdate();

    setVisibility('hidden');
    advanceTime(5000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    setVisibility('visible');
    setVisibility('visible');
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('defers visible recovery until an in-flight query finishes', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate({
      pause: true,
    });

    setVisibility('hidden');
    advanceTime(100);
    setVisibility('visible');
    advanceTime(5000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();

    rerender({ ...props, pause: false });
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  });

  it('waits until both online and visible before recovering once', () => {
    const { onTimeRangeSelect } = mountLiveUpdate();

    setOnline(false);
    setVisibility('hidden');
    advanceTime(3000);
    setOnline(true);
    advanceTime(3000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();

    setVisibility('visible');
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('does not overlap polling with a query in progress', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate();
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);

    rerender({ ...props, pause: true });
    advanceTime(10000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);

    rerender({ ...props, pause: false });
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(999);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(1);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it('clears pending recovery when live mode is disabled', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate();

    setOnline(false);
    rerender({ ...props, isLive: false });
    setOnline(true);
    advanceTime(3000);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();

    rerender({ ...props, isLive: true });
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  });

  it('clears recovery deferred by a query when live mode is disabled', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate({
      pause: true,
    });

    setVisibility('hidden');
    setVisibility('visible');
    rerender({ ...props, isLive: false });
    rerender({ ...props, isLive: false, pause: false });
    expect(onTimeRangeSelect).not.toHaveBeenCalled();

    rerender({ ...props, isLive: true, pause: false });
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  });

  it('cleans up its polling timer and browser-event listeners on unmount', () => {
    const { onTimeRangeSelect, unmount } = mountLiveUpdate();
    advanceTime(1000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);

    unmount();
    expect(jest.getTimerCount()).toBe(0);
    setOnline(false);
    setOnline(true);
    setVisibility('hidden');
    setVisibility('visible');
    advanceTime(5000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
  });

  it('replaces the polling cadence when the refresh frequency changes', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate();
    advanceTime(500);

    rerender({ ...props, refreshFrequency: 2000 });
    advanceTime(1999);
    expect(onTimeRangeSelect).not.toHaveBeenCalled();
    advanceTime(1);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    advanceTime(2000);
    expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 2 ** 31, 2 ** 31 + 1, Infinity, -Infinity, NaN])(
    'uses the default 10-second cadence for invalid frequency %s',
    refreshFrequency => {
      const setInterval = jest.spyOn(window, 'setInterval');
      const { onTimeRangeSelect } = mountLiveUpdate({ refreshFrequency });

      // Fail before advancing a zero-delay timer, which would otherwise loop
      // indefinitely under fake timers when this regression is present.
      expect(setInterval).toHaveBeenLastCalledWith(expect.any(Function), 10000);
      advanceTime(9999);
      expect(onTimeRangeSelect).not.toHaveBeenCalled();
      advanceTime(1);
      expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
      advanceTime(10000);
      expect(onTimeRangeSelect).toHaveBeenCalledTimes(2);
    },
  );

  it('uses the latest rolling window and callback after props change', () => {
    const { onTimeRangeSelect, props, rerender } = mountLiveUpdate();
    advanceTime(1000);
    const nextOnTimeRangeSelect = jest.fn();
    const nextInterval = 60 * 1000;

    rerender({
      ...props,
      interval: nextInterval,
      onTimeRangeSelect: nextOnTimeRangeSelect,
    });
    advanceTime(1000);

    expect(onTimeRangeSelect).toHaveBeenCalledTimes(1);
    expect(nextOnTimeRangeSelect).toHaveBeenCalledTimes(1);
    const end = new Date();
    expect(nextOnTimeRangeSelect).toHaveBeenLastCalledWith(
      new Date(end.getTime() - nextInterval),
      end,
      null,
    );
  });
});
