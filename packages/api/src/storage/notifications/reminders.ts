import type { LastMessage } from './types';

const HOUR = 60 * 60 * 1000;
/**
 * If nobody may have heard of an open problem, it is announced again after this
 * time, and then once a day. One hour is soon enough for a receiver that was
 * down for a minute. Every hour would send 24 copies a day to a receiver that
 * answers with an error although it took the message. Step 5 of #86 replaces
 * both with the repeat time of the alert's route.
 */
const FIRST_REMINDER_AFTER = HOUR;
const NEXT_REMINDER_AFTER = 24 * HOUR;

/** Whether the last message about an open notice should be repeated now. */
export function isUnheard({ kind, deliveries }: LastMessage, now: Date) {
  if (deliveries.length === 0) return false;
  let lastEnd = 0;
  for (const { state, finishedAt } of deliveries) {
    // Somebody has been told, or may still be.
    if (state === 'sent' || finishedAt == null) return false;
    lastEnd = Math.max(lastEnd, finishedAt.getTime());
  }
  const wait = kind === 'reminder' ? NEXT_REMINDER_AFTER : FIRST_REMINDER_AFTER;
  return now.getTime() - lastEnd >= wait;
}
