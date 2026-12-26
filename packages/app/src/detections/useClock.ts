import { useMemo } from 'react';

import { useUserPreferences } from '@/useUserPreferences';

type Time = string | number | Date;

const UNKNOWN = 'Time unknown';

function describeZone(timeZone: string, at: Time) {
  const place = timeZone.split('/').pop()?.replaceAll('_', ' ') ?? timeZone;
  if (place === 'UTC') return 'UTC';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return `${place} time`;
  const offset = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset',
  })
    .formatToParts(date)
    .find(part => part.type === 'timeZoneName')?.value;
  return `${place} time, ${offset}`;
}

/**
 * Times for people, in the time zone they chose. `zone` names it, because a
 * time without one can mislead. The year is only shown when it is not this one.
 */
export function useClock(now: number) {
  const {
    userPreferences: { isUTC, timeFormat },
  } = useUserPreferences();

  return useMemo(() => {
    const timeZone = isUTC
      ? 'UTC'
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const hour: Intl.DateTimeFormatOptions =
      timeFormat === '24h'
        ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        : { hour: 'numeric', minute: '2-digit', hour12: true };

    const formatter = (options: Intl.DateTimeFormatOptions) => {
      const format = new Intl.DateTimeFormat('en-US', { timeZone, ...options });
      return (value: Time) => {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? UNKNOWN : format.format(date);
      };
    };
    const year = formatter({ year: 'numeric' });
    const withYear = (options: Intl.DateTimeFormatOptions) => {
      const short = formatter(options);
      const long = formatter({ ...options, year: 'numeric' });
      return (value: Time) =>
        year(value) === year(now) ? short(value) : long(value);
    };

    const date: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
    const exactDay = formatter({ ...date, year: 'numeric' });
    const clock = formatter(hour);
    const moment = withYear({ ...date, ...hour });

    return {
      /** "21:40" for today, "Dec 23, 21:40" for another day. */
      format: (value: Time) =>
        exactDay(value) === exactDay(now) ? clock(value) : moment(value),
      /** Always with the date: "Dec 23, 21:40". */
      moment,
      /** "Tue, Dec 23" */
      day: withYear({ weekday: 'short', ...date }),
      /** With seconds: "21:40:07" */
      time: formatter({ ...hour, second: '2-digit' }),
      /** "Dec 23, 21:35 to 21:40" */
      range: (from: Time, to: Time) =>
        `${moment(from)} to ${
          exactDay(from) === exactDay(to) ? clock(to) : moment(to)
        }`,
      zone: describeZone(timeZone, now),
      /** The zone at another time, as summer time changes the offset. */
      zoneAt: (value: Time) => describeZone(timeZone, value),
    };
  }, [isUTC, now, timeFormat]);
}

export type Clock = ReturnType<typeof useClock>;
