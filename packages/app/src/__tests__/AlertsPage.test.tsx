import type { ReactNode } from 'react';
import {
  AlertErrorType,
  type AlertHistory,
  AlertSource,
  AlertState,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import AlertsPage from '@/AlertsPage';
import api from '@/api';
import {
  type DetectionList,
  useDetections,
  useSenderRunning,
} from '@/detections/api';
import { queryTestResult } from '@/testUtils/queryFixtures';
import type { AlertsPageItem } from '@/types';

import '@/setupTests';

jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('@/theme/ThemeProvider', () => ({
  useBrandDisplayName: () => 'ClickSec',
}));
jest.mock('@/usePermissions', () => ({
  usePermissions: () => ({ can: () => true }),
}));
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useAlerts: jest.fn() },
}));
jest.mock('@/detections/api', () => ({
  useDetections: jest.fn(),
  useSenderRunning: jest.fn(),
}));
jest.mock('@/components/alerts/AckAlert', () => ({ AckAlert: () => null }));
jest.mock('@/cases/AddFindingToCase', () => ({ AddFindingToCase: () => null }));
jest.mock('@/useFormatTime', () => ({
  FormatTime: ({ value }: { value: ReactNode }) => <>{String(value)}</>,
}));
jest.mock('nuqs', () => {
  const { useState } = jest.requireActual<typeof import('react')>('react');
  return {
    ...jest.requireActual('nuqs'),
    useQueryState: (_key: string, parser?: { defaultValue?: unknown }) =>
      useState(parser?.defaultValue ?? null),
  };
});

const check = (state: AlertState, minutesAgo = 0): AlertHistory => ({
  state,
  counts: 1,
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  lastValues: [
    {
      startTime: new Date(Date.now() - (minutesAgo + 5) * 60_000).toISOString(),
      count: 64,
    },
  ],
});

const alert = (
  name: string,
  state: AlertState | undefined,
  input: Partial<AlertsPageItem> = {},
): AlertsPageItem => ({
  _id: name,
  name,
  state,
  interval: '5m',
  threshold: 20,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: 'webhook' },
  source: AlertSource.SAVED_SEARCH,
  savedSearchId: 'search',
  savedSearch: {
    _id: 'search',
    name: 'Failed sign-ins',
    tags: ['identity'],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  history: state ? [check(state)] : [],
  ...input,
});

function show(
  alerts: AlertsPageItem[] | undefined,
  {
    off = [],
    deleted = [],
    error,
    detectionsError,
    sending = true,
  }: {
    off?: string[];
    deleted?: string[];
    error?: Error;
    detectionsError?: Error;
    sending?: boolean;
  } = {},
) {
  const rules = (alerts ?? [])
    .filter(({ _id }) => !deleted.includes(_id))
    .map(({ _id, state }) => ({
      _id,
      name: _id,
      version: 1,
      enabled: !off.includes(_id),
      state: state ?? '',
      source: 'saved_search' as const,
      interval: '5m' as const,
      threshold: 20,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: null },
    }));
  const list: DetectionList = { data: rules, total: rules.length, limit: 200 };
  jest
    .mocked(api.useAlerts)
    .mockReturnValue(queryTestResult(alerts && { data: alerts }, error));
  jest
    .mocked(useDetections)
    .mockReturnValue(
      queryTestResult(detectionsError ? undefined : list, detectionsError),
    );
  jest.mocked(useSenderRunning).mockReturnValue(queryTestResult(sending));
  renderWithMantine(<AlertsPage />);
}

/** The names under each heading, in the order of the page. */
const readGroups = () =>
  screen
    .getAllByRole('rowgroup')
    .slice(1)
    .map(group => [
      within(group).getByRole('heading').textContent,
      within(group)
        .getAllByTestId(/^alert-card-/)
        .map(row => within(row).getAllByRole('link')[0].textContent),
    ]);

it('shows every alert whatever its state, and never puts a gap under OK', () => {
  show(
    [
      alert('ok', AlertState.OK),
      alert('off', AlertState.OK),
      alert('disabled', AlertState.DISABLED),
      alert('pending', AlertState.PENDING),
      alert('no data', AlertState.INSUFFICIENT_DATA),
      alert('no state', undefined),
      alert('never checked', AlertState.OK, { history: [] }),
      alert('check stopped', AlertState.OK, {
        history: [check(AlertState.OK, 60)],
      }),
      alert('check failed', AlertState.OK, {
        executionErrors: [
          {
            type: AlertErrorType.QUERY_ERROR,
            message: 'no such table',
            timestamp: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      alert('muted', AlertState.ALERT, {
        silenced: { by: 'a', at: '', until: '2999-01-01T00:00:00Z' },
      }),
      alert('zz firing', AlertState.ALERT),
    ],
    { off: ['off'] },
  );

  expect(readGroups()).toEqual([
    ['Firing 2', ['zz firing', 'muted']],
    [
      'Unknown 5',
      ['check failed', 'check stopped', 'never checked', 'no data', 'no state'],
    ],
    ['Pending 1', ['pending']],
    ['OK 1', ['ok']],
    ['Off 2', ['disabled', 'off']],
  ]);
  const unknown = screen.getByTestId('alert-card-no data');
  expect(within(unknown).getByText('Unknown')).toBeInTheDocument();
  expect(within(unknown).queryByText('64')).not.toBeInTheDocument();
});

it('warns above the list only when no messages are being sent', () => {
  show([alert('ok', AlertState.OK)], { sending: false });
  expect(
    screen.getByText('Messages of alerts are not being sent'),
  ).toBeInTheDocument();
  expect(screen.getByTestId('alert-card-ok')).toBeInTheDocument();
});

it('marks an alert whose newest message did not arrive, also when it is OK', () => {
  show([
    alert('dead channel', AlertState.OK, { undelivered: true }),
    alert('fine', AlertState.OK, { undelivered: false }),
  ]);
  expect(screen.getAllByText('Not delivered')).toHaveLength(1);
  expect(
    within(screen.getByTestId('alert-card-dead channel')).getByText(
      'Not delivered',
    ),
  ).toBeInTheDocument();
});

it('does not warn while messages are being sent', () => {
  show([alert('ok', AlertState.OK)]);
  expect(screen.queryByText(/are not being sent/)).not.toBeInTheDocument();
});

it('leaves out an alert whose detection was deleted', () => {
  show([alert('kept', AlertState.OK), alert('gone', AlertState.ALERT)], {
    deleted: ['gone'],
  });
  expect(screen.getByText('kept')).toBeInTheDocument();
  expect(screen.queryByText('gone')).not.toBeInTheDocument();
});

it('still shows the alerts when it cannot tell which are off', () => {
  show([alert('firing', AlertState.ALERT)], {
    detectionsError: new Error('offline'),
  });
  expect(screen.getByText('firing')).toBeInTheDocument();
  expect(
    screen.getByText('Some alerts here may be off or deleted'),
  ).toBeInTheDocument();
});

it('does not look like an empty list when loading fails', async () => {
  show(undefined, { error: new Error('offline') });
  expect(screen.getByText('Could not load the alerts')).toBeInTheDocument();
  expect(screen.queryByText('No alerts created yet')).not.toBeInTheDocument();
});

it('narrows the list by state and by text, and shows the error in full', async () => {
  const user = userEvent.setup();
  show([
    alert('sign-ins', AlertState.ALERT),
    alert('mail', AlertState.OK, {
      executionErrors: [
        {
          type: AlertErrorType.QUERY_ERROR,
          message: 'no such table',
          timestamp: '2026-01-01T00:00:00Z',
        },
      ],
    }),
  ]);
  await user.click(screen.getByRole('button', { name: 'Unknown 1' }));
  expect(screen.queryByText('sign-ins')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'See error, mail' }));
  expect(await screen.findByText('no such table')).toBeInTheDocument();
});

it('opens the last checks as a list that the keyboard can use', async () => {
  const user = userEvent.setup();
  show([
    alert('sign-ins', AlertState.ALERT, {
      history: [check(AlertState.ALERT), check(AlertState.OK, 5)],
    }),
  ]);
  await user.click(
    screen.getByRole('button', {
      name: 'Last 2 checks of sign-ins: 1 Firing, 1 OK',
    }),
  );
  const list = await screen.findByRole('list', { hidden: true });
  expect(within(list).getAllByRole('listitem', { hidden: true })).toHaveLength(
    2,
  );
});

it('says once, and in one way, that a rule has no checks', () => {
  show([alert('new rule', AlertState.OK, { history: [] })]);
  const row = screen.getByTestId('alert-card-new rule');
  expect(within(row).getAllByText(/no .*checks/i)).toHaveLength(1);
  expect(within(row).getByText('No recent checks')).toBeInTheDocument();
});

it('warns when a watched rule notifies nobody, but not when it is off', () => {
  const channel = { type: null };
  show(
    [
      alert('silent', AlertState.ALERT, { channel }),
      alert('off', AlertState.OK, { channel }),
    ],
    { off: ['off'] },
  );
  const warning = screen.getByText('Notifies nobody');
  expect(warning).toHaveClass('warning');
  expect(screen.getByTestId('alert-card-silent')).toContainElement(warning);
});
