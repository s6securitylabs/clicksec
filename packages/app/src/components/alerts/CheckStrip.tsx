import * as React from 'react';
import cx from 'classnames';
import {
  type AlertHistory,
  AlertState,
} from '@hyperdx/common-utils/dist/types';
import { Anchor, Popover, Text, UnstyledButton } from '@mantine/core';

import { CHECKS_SHOWN, isFailedCheck } from '@/detections/ruleStatus';
import { formatValue } from '@/detections/ruleText';

import { getCheckUrl } from './checkUrl';

import styles from './CheckStrip.module.scss';

type CheckResult =
  | 'firing'
  | 'pending'
  | 'ok'
  | 'no-data'
  | 'failed'
  | 'undelivered';

const RESULT_LABELS: Record<CheckResult, string> = {
  firing: 'Firing',
  pending: 'Pending',
  ok: 'OK',
  'no-data': 'No data',
  failed: 'Check failed',
  undelivered: 'Message not delivered',
};

const RESULT_CLASSES: Record<CheckResult, string> = {
  firing: styles.firing,
  pending: styles.pending,
  ok: styles.ok,
  'no-data': styles.unknown,
  failed: styles.unknown,
  undelivered: styles.unknown,
};

function getResult(check: AlertHistory): CheckResult {
  if (isFailedCheck(check)) return 'failed';
  switch (check.state) {
    case AlertState.OK:
      return 'ok';
    case AlertState.PENDING:
      return 'pending';
    case AlertState.INSUFFICIENT_DATA:
      return 'no-data';
    case AlertState.ALERT:
      return 'firing';
    default:
      // The check worked but its message was not delivered. The API keeps no
      // result for it, so nobody can say that it was fine.
      return 'undelivered';
  }
}

function describeChecks(results: CheckResult[]): string {
  const counts = new Map<CheckResult, number>();
  results.forEach(result => counts.set(result, (counts.get(result) ?? 0) + 1));
  return Array.from(counts)
    .map(([result, count]) => `${count} ${RESULT_LABELS[result]}`)
    .join(', ');
}

/**
 * The last checks of a rule, oldest first. The bars are too thin to press one
 * by one, so the whole strip opens a list that has the links.
 */
export function CheckStrip({
  ruleName,
  history,
  alertUrl,
  formatTime,
}: {
  ruleName: string;
  /** Newest first, as the API returns it. */
  history: AlertHistory[];
  alertUrl?: string;
  formatTime: (time: string) => string;
}) {
  const checks = history.slice(0, CHECKS_SHOWN);
  if (checks.length === 0) {
    return (
      <Text size="xs" c="dimmed">
        No recent checks
      </Text>
    );
  }
  const results = checks.map(getResult);
  const missing = Array.from({ length: CHECKS_SHOWN - checks.length });

  return (
    <Popover position="bottom-end" shadow="md" withArrow trapFocus returnFocus>
      <Popover.Target>
        <UnstyledButton
          className={styles.strip}
          aria-label={`Last ${checks.length} checks of ${ruleName}: ${describeChecks(results)}`}
        >
          {missing.map((_, index) => (
            <span
              key={`none-${index}`}
              className={cx(styles.bar, styles.none)}
            />
          ))}
          {results
            .map((result, index) => (
              <span
                key={checks[index].createdAt}
                className={cx(styles.bar, RESULT_CLASSES[result])}
              />
            ))
            .reverse()}
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="xs">
        {/* The list takes the focus: a rule with only old checks has no links. */}
        <ul
          className={styles.list}
          aria-label="Last checks, newest first"
          tabIndex={-1}
          data-autofocus
        >
          {checks.map((check, index) => {
            const href = getCheckUrl(check, alertUrl);
            const value = check.lastValues.at(-1)?.count;
            return (
              <li key={check.createdAt} className={styles.item}>
                <span
                  aria-hidden="true"
                  className={cx(styles.bar, RESULT_CLASSES[results[index]])}
                />
                <span>{formatTime(check.createdAt)}</span>
                <span>
                  {RESULT_LABELS[results[index]]}
                  {value != null && `, ${formatValue(value)}`}
                </span>
                {href && (
                  <Anchor
                    href={href}
                    size="xs"
                    aria-label={`Open the time of the check at ${formatTime(check.createdAt)}`}
                  >
                    Open
                  </Anchor>
                )}
              </li>
            );
          })}
        </ul>
      </Popover.Dropdown>
    </Popover>
  );
}
