import { useCallback, useEffect, useRef } from 'react';
import { useDocumentVisibility, useNetwork } from '@mantine/hooks';

export function useLiveUpdate({
  isLive,
  interval,
  refreshFrequency,
  onTimeRangeSelect,
  pause,
}: {
  isLive: boolean;
  interval: number;
  refreshFrequency: number;
  onTimeRangeSelect: (
    start: Date,
    end: Date,
    displayedTimeInputValue?: string | null,
  ) => void;
  pause: boolean;
}) {
  const documentState = useDocumentVisibility();
  const { online } = useNetwork();
  const refreshPendingRef = useRef(false);
  const refresh = useCallback(() => {
    // eslint-disable-next-line no-restricted-syntax
    const end = new Date();
    onTimeRangeSelect(new Date(end.getTime() - interval), end, null);
  }, [onTimeRangeSelect, interval]);

  useEffect(() => {
    if (!isLive) {
      refreshPendingRef.current = false;
      return;
    }
    if (!online || documentState !== 'visible') {
      refreshPendingRef.current = true;
      return;
    }
    // Keep the current window until its queries finish, including recovery.
    if (pause) return;
    if (refreshPendingRef.current) {
      refreshPendingRef.current = false;
      refresh();
    }
    const frequency =
      Number.isInteger(refreshFrequency) &&
      refreshFrequency >= 1000 &&
      refreshFrequency <= 2147483647
        ? refreshFrequency
        : 10000;
    const timer = window.setInterval(refresh, frequency);
    return () => window.clearInterval(timer);
  }, [isLive, online, documentState, pause, refresh, refreshFrequency]);
}
