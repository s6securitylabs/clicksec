import { useCallback } from 'react';
import { Alert, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useQueryClient } from '@tanstack/react-query';

import {
  fetchWindowCost,
  useDetectionHealth,
  useWindowCost,
  type WindowCost,
} from '@/detections/api';

const TITLE = 'This rule reads a lot of logs';

/** What to tell the person who saves a rule, or nothing if it is fine. */
export function windowCostMessage({ result, rows, maxRows }: WindowCost) {
  if (result !== 'in_parts' && result !== 'too_large') return;
  const limit = maxRows.toLocaleString('en-US');
  const amount =
    rows === undefined
      ? `One check would read more than the limit of ${limit} rows.`
      : `One check would read about ${rows.toLocaleString('en-US')} rows. The limit is ${limit}.`;
  if (result === 'in_parts')
    return `${amount} If a check passes the limit, ClickSec reads its window in parts, so the rule still works, but each check takes longer.`;
  return `${amount} A check that passes the limit fails, and the rule then finds nothing. Make the filter narrower or run the rule more often, so that each check covers less time.`;
}

/** On the page of a rule. A new version is estimated again. */
export function WindowCostNotice({
  id,
  version,
}: {
  id: string;
  version: number;
}) {
  const { data } = useWindowCost(id, version);
  const message = data && windowCostMessage(data);
  return message ? (
    <Alert variant="warning" title={TITLE}>
      {message}
    </Alert>
  ) : null;
}

/** A single failure often passes by itself. */
const MANY_FAILURES = 3;

/** On the page of a rule: its checks have failed several times in a row. */
export function FailingNotice({ id }: { id: string }) {
  const { data } = useDetectionHealth(id);
  if (!data || data.consecutiveFailures < MANY_FAILURES) return null;
  const at = (window: string) => new Date(window).toLocaleString();
  return (
    <Alert
      variant="danger"
      title={`The last ${data.consecutiveFailures}${data.failureCountIsLowerBound ? ' or more' : ''} checks failed`}
    >
      <Text size="sm">
        {data.firstFailedWindow &&
          `The first of them was for the window ending ${at(data.firstFailedWindow)}. `}
        {data.lastSuccessfulWindow &&
          `The last check that worked was for the window ending ${at(data.lastSuccessfulWindow)}. `}
        Until a check works again, this rule finds nothing. The time since then
        is checked afterwards.
      </Text>
    </Alert>
  );
}

/** Says, after a rule was saved elsewhere, that it reads a lot. */
export async function warnAboutWindowCost(alertId: string | undefined) {
  if (!alertId) return;
  // The rule is saved already, and this is only a hint.
  const cost = await fetchWindowCost(alertId).catch(() => undefined);
  const message = cost && windowCostMessage(cost);
  if (message)
    notifications.show({
      color: 'yellow',
      title: TITLE,
      message,
      autoClose: false,
    });
}

type SavedDashboard = {
  id: string;
  tiles: { id: string; config: { alert?: { id?: string } } }[];
};

/** The same for the rule of a dashboard tile, once the dashboard is saved. */
export function useWarnAboutTile() {
  const queryClient = useQueryClient();
  return useCallback(
    (dashboardId: string, tileId: string) => {
      const rule = queryClient
        .getQueryData<SavedDashboard[]>(['dashboards'])
        ?.find(({ id }) => id === dashboardId)
        ?.tiles.find(({ id }) => id === tileId)?.config.alert;
      void warnAboutWindowCost(rule?.id);
    },
    [queryClient],
  );
}
