import * as React from 'react';
import cx from 'classnames';
import { formatRelative } from 'date-fns';
import { AlertHistory, AlertState } from '@hyperdx/common-utils/dist/types';
import { Group, Tooltip, UnstyledButton } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconExclamationCircle } from '@tabler/icons-react';

import { AddFindingToCase } from '@/cases/AddFindingToCase';
import type { AlertsPageItem } from '@/types';
import { usePermissions } from '@/usePermissions';

import {
  ALERT_ERROR_TYPE_LABELS,
  AlertErrorsModal,
  getUniqueErrors,
} from './AlertErrors';
import { getCheckUrl } from './checkUrl';

import styles from '@styles/AlertsPage.module.scss';

const HISTORY_ITEMS = 18;

function stateToBgColorClass(state: AlertState) {
  switch (state) {
    case AlertState.OK:
      return styles.ok;
    case AlertState.PENDING:
      return styles.pending;
    default:
      return styles.alarm;
  }
}

function AlertHistoryCard({
  history,
  alertUrl,
}: {
  history: AlertHistory;
  alertUrl?: string;
}) {
  const start = new Date(history.createdAt.toString());

  // eslint-disable-next-line no-restricted-syntax
  const today = React.useMemo(() => new Date(), []);

  const href = getCheckUrl(history, alertUrl);

  const content = (
    <div
      className={cx(
        styles.historyCard,
        stateToBgColorClass(history.state),
        href && styles.clickable,
      )}
    />
  );

  const count = history.counts ?? 0;
  const pending = history.state === AlertState.PENDING ? 'pending' : '';
  const alert = `alert${count === 0 || count > 1 ? 's' : ''}`;
  const time = formatRelative(start, today);
  const label = `${count} ${pending} ${alert} ${time}`;

  return (
    <Tooltip label={label} color="dark" withArrow>
      {href ? (
        <a href={href} className={styles.historyCardLink}>
          {content}
        </a>
      ) : (
        content
      )}
    </Tooltip>
  );
}

function AlertErrorsIndicator({ alert }: { alert: AlertsPageItem }) {
  const [opened, { open, close }] = useDisclosure(false);

  const { uniqueErrors, uniqueTypes } = React.useMemo(() => {
    const errors = getUniqueErrors(alert.executionErrors);
    const types = Array.from(new Set(errors.map(error => error.type)));
    return { uniqueErrors: errors, uniqueTypes: types };
  }, [alert.executionErrors]);

  if (uniqueErrors.length === 0) return null;

  const errorType =
    uniqueTypes.length === 1
      ? ALERT_ERROR_TYPE_LABELS[uniqueTypes[0]]
      : 'Multiple Errors';

  return (
    <>
      <Tooltip
        label={`${errorType} (Click for details)`}
        multiline
        maw={400}
        withArrow
        color="dark"
      >
        <UnstyledButton
          data-testid={`alert-error-icon-${alert._id}`}
          onClick={open}
          style={{
            display: 'inline-flex',
            color: 'var(--mantine-color-red-6)',
            cursor: 'pointer',
          }}
          aria-label="View alert execution errors"
        >
          <IconExclamationCircle size={18} />
        </UnstyledButton>
      </Tooltip>

      <AlertErrorsModal
        alertId={alert._id}
        errors={uniqueErrors}
        opened={opened}
        onClose={close}
      />
    </>
  );
}

export function AlertHistoryCardList({
  alert,
  alertUrl,
  canEdit = true,
}: {
  alert: AlertsPageItem;
  alertUrl?: string;
  canEdit?: boolean;
}) {
  const permissions = usePermissions();
  const { history } = alert;
  const finding = history.find(
    item =>
      item.state === AlertState.ALERT &&
      item.lastValues?.[0]?.startTime != null,
  );
  const items = React.useMemo(() => {
    if (history.length < HISTORY_ITEMS) {
      return history;
    }
    return history.slice(0, HISTORY_ITEMS);
  }, [history]);

  const paddingItems = React.useMemo(() => {
    if (history.length > HISTORY_ITEMS) {
      return [];
    }
    return new Array(HISTORY_ITEMS - history.length).fill(null);
  }, [history]);

  return (
    <Group gap="xs" wrap="nowrap">
      {finding && (
        <AddFindingToCase
          alertId={alert._id}
          name={alert.name || alert.savedSearch?.name || 'Detection finding'}
          from={new Date(finding.lastValues[0].startTime).getTime()}
          to={new Date(finding.createdAt).getTime()}
          canEdit={canEdit && permissions.can('investigation:write')}
        />
      )}
      <AlertErrorsIndicator alert={alert} />
      {items.length > 0 && (
        <div className={styles.historyCardWrapper}>
          {paddingItems.map((_, index) => (
            <Tooltip label="No data" withArrow key={index}>
              <div className={styles.historyCard} />
            </Tooltip>
          ))}
          {items
            .slice()
            .reverse()
            .map((history, index) => (
              <AlertHistoryCard
                key={index}
                history={history}
                alertUrl={alertUrl}
              />
            ))}
        </div>
      )}
    </Group>
  );
}
