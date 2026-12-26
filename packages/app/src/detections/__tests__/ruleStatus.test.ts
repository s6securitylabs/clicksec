import {
  AlertErrorType,
  type AlertHistory,
  AlertState,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';

import {
  getLatestValue,
  getRuleStatus,
  getStatusStreak,
  groupOf,
  isUndelivered,
  type RuleStateInput,
} from '@/detections/ruleStatus';

const NOW = Date.parse('2026-12-25T12:00:00Z');

/** Newest first, five minutes apart, like the API returns them. */
const checks = (...states: AlertState[]): AlertHistory[] =>
  states.map((state, index) => ({
    state,
    counts: 1,
    createdAt: new Date(NOW - index * 300_000).toISOString(),
    lastValues: [],
  }));

const error = (type: AlertErrorType, message = 'broken') => ({
  type,
  message,
  timestamp: new Date(NOW).toISOString(),
});

const rule = (input: Partial<RuleStateInput>): RuleStateInput => ({
  enabled: true,
  interval: '5m',
  state: AlertState.OK,
  history: checks(AlertState.OK),
  ...input,
});

describe('getRuleStatus', () => {
  it.each([
    [AlertState.ALERT, 'firing'],
    [AlertState.INSUFFICIENT_DATA, 'no-data'],
    [AlertState.PENDING, 'pending'],
    [AlertState.OK, 'ok'],
    [AlertState.DISABLED, 'off'],
  ])('reads %s as %s', (state, status) => {
    expect(getRuleStatus(rule({ state }), NOW)).toBe(status);
  });

  it('is off when the rule is turned off, whatever its last state was', () => {
    expect(
      getRuleStatus(rule({ enabled: false, state: AlertState.ALERT }), NOW),
    ).toBe('off');
  });

  it('never calls a rule OK that was not judged', () => {
    const failed = {
      ...checks(AlertState.ERROR)[0],
      errors: [error(AlertErrorType.QUERY_TIMEOUT)],
    };
    const notJudged: Partial<RuleStateInput>[] = [
      { state: undefined },
      { state: 'SOMETHING_NEW' },
      { history: [] },
      { executionErrors: [error(AlertErrorType.QUERY_ERROR)] },
      {
        executionErrors: [
          error(AlertErrorType.WEBHOOK_ERROR, 'Evaluation is paused until'),
        ],
      },
      { history: [failed, ...checks(AlertState.OK)] },
      { state: AlertState.PENDING, history: [failed] },
    ];
    notJudged.forEach(input =>
      expect(groupOf(getRuleStatus(rule(input), NOW))).toBe('unknown'),
    );
  });

  it('stops trusting a result after two missed checks', () => {
    const history = checks(AlertState.OK);
    const minutes = (count: number) => NOW + count * 60_000;
    expect(getRuleStatus(rule({ history }), minutes(15))).toBe('ok');
    expect(getRuleStatus(rule({ history }), minutes(16))).toBe('not-checked');
  });

  it('keeps a firing rule on top when a later check fails or is missed', () => {
    const input = rule({
      state: AlertState.ALERT,
      history: [],
      executionErrors: [error(AlertErrorType.QUERY_ERROR)],
    });
    expect(getRuleStatus(input, NOW)).toBe('firing');
  });

  it('does not mistake a message that was not delivered for a failed check', () => {
    const undelivered = error(AlertErrorType.WEBHOOK_ERROR, 'HTTP 500');
    const history = checks(AlertState.ERROR);
    history[0].errors = [undelivered];
    expect(
      getRuleStatus(rule({ history, executionErrors: [undelivered] }), NOW),
    ).toBe('ok');
  });

  it('judges by the state alone when the checks could not be loaded', () => {
    expect(getRuleStatus(rule({ history: undefined }), NOW)).toBe('ok');
  });
});

describe('getStatusStreak', () => {
  it('counts back to the first check with the same result', () => {
    const { ALERT, OK } = AlertState;
    expect(getStatusStreak('firing', checks(ALERT, ALERT, OK, ALERT))).toEqual({
      checks: 2,
      since: '2026-12-25T11:55:00.000Z',
      atLeast: false,
    });
  });

  it('says that it may be longer when every check we have is the same', () => {
    const history = checks(...Array<AlertState>(20).fill(AlertState.ALERT));
    expect(getStatusStreak('firing', history)?.atLeast).toBe(true);
  });
});

describe('isUndelivered', () => {
  it.each([
    ['the newest message did not arrive', { undelivered: true }, true],
    ['it arrived', { undelivered: false }, false],
    ['an older API does not say', {}, false],
    [
      'the last check found no channel',
      {
        undelivered: false,
        executionErrors: [error(AlertErrorType.WEBHOOK_ERROR)],
      },
      true,
    ],
    [
      'only the search failed',
      { executionErrors: [error(AlertErrorType.QUERY_ERROR)] },
      false,
    ],
  ])('when %s', (_, input, expected) => {
    expect(isUndelivered(input)).toBe(expected);
  });
});

describe('getLatestValue', () => {
  const [check] = checks(AlertState.OK);
  check.lastValues = [
    { startTime: '2026-12-25T11:50:00Z', count: 99 },
    { startTime: '2026-12-25T11:55:00Z', count: 3 },
    { startTime: '2026-12-25T11:55:00Z', count: 7 },
  ];

  it('takes the group that is closest to firing, at the newest time', () => {
    expect(getLatestValue([check], AlertThresholdType.ABOVE)).toBe(7);
    expect(getLatestValue([check], AlertThresholdType.BELOW)).toBe(3);
  });

  it('has no value when the check kept none', () => {
    expect(
      getLatestValue(checks(AlertState.OK), AlertThresholdType.ABOVE),
    ).toBeUndefined();
  });
});
