import { isUnheard } from '@/storage/notifications/reminders';
import type { DeliveryState, LastMessage } from '@/storage/notifications/types';

const MINUTE = 60_000;
const now = new Date('2026-12-25T12:00:00Z');
const ended = (state: DeliveryState, minutesAgo: number | null) => ({
  channelName: 'Main',
  state,
  resultCode: null,
  finishedAt:
    minutesAgo == null ? null : new Date(now.getTime() - minutesAgo * MINUTE),
});
const last = (
  kind: LastMessage['kind'],
  ...deliveries: LastMessage['deliveries']
): LastMessage => ({ noticeId: 'n', number: 1, kind, deliveries });

describe('isUnheard', () => {
  it.each([
    ['uncertain', 59, false],
    ['uncertain', 60, true],
    ['failed', 60, true],
    ['sent', 600, false],
  ] as const)('a problem that was %s %i minutes ago: %s', (state, ago, due) => {
    expect(isUnheard(last('problem', ended(state, ago)), now)).toBe(due);
  });

  it.each([
    [24 * 60 - 1, false],
    [24 * 60, true],
  ])('a reminder that failed %i minutes ago: %s', (ago, due) => {
    expect(isUnheard(last('reminder', ended('failed', ago)), now)).toBe(due);
  });

  it('waits for the last channel, and is silent if one channel has it', () => {
    const failed = ended('failed', 600);
    expect(isUnheard(last('problem', failed, ended('failed', 10)), now)).toBe(
      false,
    );
    expect(isUnheard(last('problem', failed, ended('queued', null)), now)).toBe(
      false,
    );
    expect(isUnheard(last('problem', failed, ended('sent', 600)), now)).toBe(
      false,
    );
  });

  it('has nothing to repeat when there was no channel', () => {
    expect(isUnheard(last('problem'), now)).toBe(false);
  });
});
