import { AlertState } from '@/models/alert';
import {
  decideSuppression,
  MAX_SUPPRESSION_WINDOW_MINUTES,
  type SuppressionRuleInput,
} from '@/tasks/checkAlerts/suppression';

const NOW = new Date('2026-09-09T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60 * 1000);

const rule = (
  over: Partial<SuppressionRuleInput> = {},
): SuppressionRuleInput => ({
  id: 'rule-1',
  enabled: true,
  windowMinutes: 30,
  ...over,
});

const decide = (over: Parameters<typeof decideSuppression>[0]) =>
  decideSuppression(over);

describe('suppression decision (SEC-05)', () => {
  it('suppresses a repeat firing inside the window', () => {
    const d = decide({
      rule: rule(),
      lastFiredAt: minutesAgo(10),
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d.suppress).toBe(true);
    expect(d).toMatchObject({ reason: 'within_window', ruleId: 'rule-1' });
  });

  it('does not suppress once the window has elapsed', () => {
    const d = decide({
      rule: rule(),
      lastFiredAt: minutesAgo(31),
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'window_elapsed' });
  });

  it('does not suppress the first firing', () => {
    const d = decide({
      rule: rule(),
      lastFiredAt: null,
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'no_previous_firing' });
  });

  it('never suppresses an ERROR evaluation', () => {
    // A failing detection must stay visible; suppressing it would render a
    // broken detection as quiet.
    const d = decide({
      rule: rule(),
      lastFiredAt: minutesAgo(1),
      state: AlertState.ERROR,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'error_state' });
  });

  it('never suppresses a resolution notification', () => {
    // Suppressing an OK would leave operators believing a firing is ongoing.
    const d = decide({
      rule: rule(),
      lastFiredAt: minutesAgo(1),
      state: AlertState.OK,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'not_a_firing' });
  });

  it('does not suppress when there is no rule or the rule is disabled', () => {
    expect(
      decide({
        rule: null,
        lastFiredAt: minutesAgo(1),
        state: AlertState.ALERT,
        now: NOW,
      }),
    ).toEqual({ suppress: false, reason: 'no_rule' });
    expect(
      decide({
        rule: rule({ enabled: false }),
        lastFiredAt: minutesAgo(1),
        state: AlertState.ALERT,
        now: NOW,
      }),
    ).toEqual({ suppress: false, reason: 'rule_disabled' });
  });

  it('rejects windows that are absent, negative, zero or above the ceiling', () => {
    for (const windowMinutes of [
      0,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_SUPPRESSION_WINDOW_MINUTES + 1,
    ]) {
      expect(
        decide({
          rule: rule({ windowMinutes }),
          lastFiredAt: minutesAgo(1),
          state: AlertState.ALERT,
          now: NOW,
        }),
      ).toEqual({ suppress: false, reason: 'invalid_window' });
    }
  });

  it('accepts the ceiling itself', () => {
    const d = decide({
      rule: rule({ windowMinutes: MAX_SUPPRESSION_WINDOW_MINUTES }),
      lastFiredAt: minutesAgo(1),
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d.suppress).toBe(true);
  });

  it('cannot be made to suppress indefinitely by clock skew', () => {
    // A future lastFiredAt would otherwise extend the window forever.
    const d = decide({
      rule: rule(),
      lastFiredAt: new Date(NOW.getTime() + 60 * 60 * 1000),
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'clock_skew' });
  });

  it('treats the window boundary as elapsed, not suppressed', () => {
    const d = decide({
      rule: rule({ windowMinutes: 30 }),
      lastFiredAt: minutesAgo(30),
      state: AlertState.ALERT,
      now: NOW,
    });
    expect(d).toEqual({ suppress: false, reason: 'window_elapsed' });
  });
});
