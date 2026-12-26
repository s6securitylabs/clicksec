import { fireEvent, screen } from '@testing-library/react';

import {
  useAlertDeliveries,
  useDetectionExecutions,
  useDetectionFindings,
  useDetectionGaps,
  useDetectionMutation,
} from '@/detections/api';
import { DetectionHistory } from '@/detections/DetectionHistory';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

jest.mock('@/detections/api', () => ({
  useAlertDeliveries: jest.fn(),
  useDetectionExecutions: jest.fn(),
  useDetectionFindings: jest.fn(),
  useDetectionGaps: jest.fn(),
  useDetectionMutation: jest.fn(),
}));
jest.mock('@/cases/AddFindingToCase', () => ({
  AddFindingToCase: ({ alertHistoryId }: { alertHistoryId: string }) => (
    <span>Finding {alertHistoryId}</span>
  ),
}));
const mutate = jest.fn();
type Finding = NonNullable<
  ReturnType<typeof useDetectionFindings>['data']
>[number];
type Execution = NonNullable<
  ReturnType<typeof useDetectionExecutions>['data']
>[number];

function mockDeliveryEvidence({
  finding = {},
  execution = {},
  notification = {},
}: {
  finding?: Partial<Finding>;
  execution?: Partial<Execution>;
  notification?: Partial<Execution['notifications'][number]>;
} = {}) {
  jest.mocked(useDetectionFindings).mockReturnValue(
    queryTestResult([
      {
        _id: 'history1',
        createdAt: '2026-10-06T10:01:00Z',
        state: 'ALERT',
        counts: 2,
        fired: false,
        group: 'alice',
        executionId: 'run1',
        ruleVersion: 3,
        ...finding,
      },
    ]),
  );
  const executionEvidence: Execution = {
    _id: 'run1',
    version: 4,
    status: 'needs_reconciliation',
    ruleVersion: 3,
    windowStart: '2026-10-06T10:01:00Z',
    notifications: [
      {
        key: 'receipt',
        group: 'alice',
        state: 'ALERT',
        targetId: 'destination1',
        status: 'uncertain',
        ...notification,
      },
    ],
    decisions: [],
    ...execution,
  };
  jest
    .mocked(useDetectionExecutions)
    .mockReturnValue(queryTestResult([executionEvidence]));
  return executionEvidence;
}

function renderHistory() {
  renderWithMantine(
    <DetectionHistory
      id="rule1"
      name="Denied exports"
      canEdit={false}
      canInvestigate={false}
    />,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(useDetectionMutation).mockReturnValue(mutationTestResult(mutate));
  jest
    .mocked(useAlertDeliveries)
    .mockReturnValue(
      queryTestResult({ data: [], limit: 50, senderRunning: true }),
    );
  mockDeliveryEvidence();
  jest.mocked(useDetectionGaps).mockReturnValue(queryTestResult([]));
});
it('shows delivery uncertainty honestly and gives viewers no reconciliation action', () => {
  renderWithMantine(
    <DetectionHistory
      id="rule1"
      name="Denied exports"
      canEdit={false}
      canInvestigate={false}
    />,
  );
  expect(screen.getByText('Notification not acknowledged')).toBeInTheDocument();
  expect(screen.getByText(/Automatic evaluation is held/)).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Confirm not delivered' }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText('Finding history1')).not.toBeInTheDocument();
});
it('requires a reason and submits the exact owned execution version without requesting a resend', () => {
  renderWithMantine(
    <DetectionHistory
      id="rule1"
      name="Denied exports"
      canEdit
      canInvestigate
    />,
  );
  expect(screen.getByText('Finding history1')).toBeInTheDocument();
  const button = screen.getByRole('button', { name: 'Confirm not delivered' });
  expect(button).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Reconciliation reason'), {
    target: { value: 'Receiver audit confirms no delivery' },
  });
  fireEvent.click(button);
  expect(mutate).toHaveBeenCalledWith({
    action: 'reconcile',
    id: 'rule1',
    executionId: 'run1',
    expectedVersion: 4,
    decision: 'confirm_not_delivered',
    reason: 'Receiver audit confirms no delivery',
  });
});

it('acknowledges an exact OK recovery receipt even when fired is false', () => {
  mockDeliveryEvidence({
    finding: { state: 'OK', fired: false },
    notification: { state: 'OK', status: 'acknowledged' },
  });
  renderHistory();
  expect(screen.getByText('Notification acknowledged')).toBeInTheDocument();
  expect(
    screen.queryByText('Notification not acknowledged'),
  ).not.toBeInTheDocument();
});

const OWN = 'This check wrote a message about it';
const EARLIER = 'An earlier check wrote a message about it';
const NONE = 'No message about it';
const UNKNOWN = 'It is not known whether there was a message about it';

it.each([
  ['ALERT', true, OWN],
  ['ALERT', undefined, EARLIER],
  ['ALERT', false, NONE],
  ['PENDING', undefined, EARLIER],
  // A late check announced it, and it was over at the end of that check.
  ['OK', true, OWN],
])(
  'says for a check without receipts who wrote about a %s finding (fired=%s)',
  (state, fired, text) => {
    mockDeliveryEvidence({
      finding: { state, fired },
      execution: { notifications: [], status: 'completed' },
    });
    renderHistory();
    expect(screen.getByText(text)).toBeInTheDocument();
  },
);

it('says nothing about messages when a check found no problem', () => {
  mockDeliveryEvidence({
    finding: { state: 'OK', fired: false },
    execution: { notifications: [], status: 'completed' },
  });
  renderHistory();
  expect(screen.queryByText(/wrote a message|No message/)).toBeNull();
});

it('does not guess when the check of an unannounced problem is unknown', () => {
  mockDeliveryEvidence({ finding: { fired: false } });
  jest
    .mocked(useDetectionExecutions)
    .mockReturnValue(queryTestResult<Execution[]>([]));
  renderHistory();
  expect(screen.getByText(UNKNOWN)).toBeInTheDocument();
});

it.each([
  [500, '500 groups were left out.'],
  [0, 'Only the newest value of each group was kept.'],
])('says that a check was too large to keep (%s groups)', (groups, text) => {
  mockDeliveryEvidence({ execution: { shortened: { groups } } });
  renderHistory();
  expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
});

it.each([
  ['ALERT', 'OK'],
  ['OK', 'ALERT'],
])(
  'does not use a %s receipt to acknowledge a %s finding',
  (receiptState, findingState) => {
    mockDeliveryEvidence({
      finding: { state: findingState, fired: true },
      notification: { state: receiptState, status: 'acknowledged' },
    });
    renderHistory();
    expect(screen.getByText(OWN)).toBeInTheDocument();
    expect(
      screen.queryByText('Notification acknowledged'),
    ).not.toBeInTheDocument();
  },
);

it.each(['bob', 'Alice', ' alice '])(
  'does not acknowledge a receipt for a different group (%s)',
  group => {
    mockDeliveryEvidence({
      finding: { fired: true },
      notification: { group, status: 'acknowledged' },
    });
    renderHistory();
    expect(screen.getByText(OWN)).toBeInTheDocument();
  },
);

it.each([[undefined], ['']])(
  'normalizes the all-events finding group %s to an empty receipt group',
  group => {
    mockDeliveryEvidence({
      finding: { group },
      notification: { group: '', status: 'acknowledged' },
    });
    renderHistory();
    expect(screen.getByText('Notification acknowledged')).toBeInTheDocument();
  },
);

it('does not borrow an acknowledged receipt from a different execution', () => {
  const execution = mockDeliveryEvidence({ finding: { fired: true } });
  jest.mocked(useDetectionExecutions).mockReturnValue(
    queryTestResult([
      { ...execution, notifications: [] },
      {
        ...execution,
        _id: 'run2',
        notifications: [
          { ...execution.notifications[0], status: 'acknowledged' },
        ],
      },
    ]),
  );
  renderHistory();
  expect(screen.getByText(OWN)).toBeInTheDocument();
  expect(screen.queryByText('Notification acknowledged')).toBeNull();
});

it.each(['uncertain', 'abandoned'])(
  'does not treat a matching %s receipt as acknowledged, even when fired=true',
  status => {
    mockDeliveryEvidence({
      finding: { fired: true },
      notification: { status },
    });
    renderHistory();
    expect(
      screen.getByText('Notification not acknowledged'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Notification acknowledged'),
    ).not.toBeInTheDocument();
  },
);

it.each([
  ['no executions', []],
  ['missing execution', [{ _id: 'run2' }]],
  [
    'truncated recent execution history',
    Array.from({ length: 50 }, (_, index) => ({ _id: `other-run-${index}` })),
  ],
])('claims no receipt for %s', (_label, executions) => {
  const execution = mockDeliveryEvidence({
    finding: { fired: true },
    notification: { status: 'acknowledged' },
  });
  jest
    .mocked(useDetectionExecutions)
    .mockReturnValue(
      queryTestResult(executions.map(item => ({ ...execution, ...item }))),
    );
  renderHistory();
  expect(screen.getByText(OWN)).toBeInTheDocument();
  expect(
    screen.queryByText('Notification acknowledged'),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText('Notification not acknowledged'),
  ).not.toBeInTheDocument();
});

it.each(['loading', 'error', 'missing data'])(
  'claims no receipt when executions have %s',
  state => {
    const execution = mockDeliveryEvidence({
      finding: { fired: true },
      notification: { status: 'acknowledged' },
    });
    jest
      .mocked(useDetectionExecutions)
      .mockReturnValue(
        queryTestResult<Execution[]>(
          state === 'error' ? [execution] : undefined,
          state === 'error' ? new Error('Execution fetch failed') : undefined,
          state === 'loading',
        ),
      );
    renderHistory();
    expect(screen.getByText(OWN)).toBeInTheDocument();
    expect(
      screen.queryByText('Notification acknowledged'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Notification not acknowledged'),
    ).not.toBeInTheDocument();
  },
);

it.each([
  'acknowledged',
  'uncertain',
  'abandoned',
  'loading',
  'error',
  'missing',
])('prioritizes suppression over %s delivery evidence', state => {
  const execution = mockDeliveryEvidence({
    finding: { fired: true, suppressed: true },
    notification: { status: state },
  });
  if (state === 'loading' || state === 'error' || state === 'missing') {
    jest
      .mocked(useDetectionExecutions)
      .mockReturnValue(
        queryTestResult<Execution[]>(
          state === 'error' ? [execution] : undefined,
          state === 'error' ? new Error('Execution fetch failed') : undefined,
          state === 'loading',
        ),
      );
  }
  renderHistory();
  expect(screen.getByText('Notification suppressed')).toBeInTheDocument();
  expect(
    screen.queryByText('Notification acknowledged'),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText('Notification not acknowledged'),
  ).not.toBeInTheDocument();
});

it('shows when late logs arrived and when they were written', () => {
  mockDeliveryEvidence({
    finding: {
      timeBasis: 'arrival',
      createdAt: '2026-10-06T10:01:00Z',
      lastValues: [{ startTime: '2026-10-06T10:00:00Z', count: 2 }],
      eventTimes: {
        first: '2026-10-06T08:00:00Z',
        last: '2026-10-06T09:59:00Z',
      },
    },
  });
  renderHistory();
  const time = (value: string) => new Date(value).toLocaleString();
  expect(
    screen.getByText(/This rule counts logs by when they arrived/),
  ).toHaveTextContent('one minute after the window ends');
  expect(screen.getByText(/^Arrived:/)).toHaveTextContent(
    `Arrived: ${time('2026-10-06T10:00:00Z')} to ${time('2026-10-06T10:01:00Z')}`,
  );
  expect(screen.getByText(/^Time written in the logs:/)).toHaveTextContent(
    `${time('2026-10-06T08:00:00Z')} to ${time('2026-10-06T09:59:00Z')}`,
  );
});

it.each([
  ['event_sql', /its SQL is written by hand/],
  [
    'event_index_missing',
    /because the log table is not prepared for arrival time yet\./,
  ],
  ['event_index_building', /still preparing the log table/],
])('says why a rule uses the time in the event: %s', (timeBasis, reason) => {
  mockDeliveryEvidence({ finding: { timeBasis } });
  renderHistory();
  expect(screen.getByText(reason)).toBeInTheDocument();
  expect(screen.queryByText(/^Arrived:/)).not.toBeInTheDocument();
});

it('says on the finding and for the rule that old logs may not have been checked', () => {
  const minute = (value: number) => `2026-10-06T10:0${value}:00Z`;
  const finding = (at: number, unchecked = true) => ({
    _id: `history${at}`,
    createdAt: minute(at),
    state: 'OK',
    counts: 0,
    fired: false,
    executionId: `run${at}`,
    ruleVersion: 3,
    timeBasis: 'arrival',
    ...(unchecked && {
      uncheckedLogs: {
        arrivedFrom: minute(at - 1),
        arrivedTo: minute(at),
        writtenBefore: '2026-10-06T09:00:00Z',
      },
    }),
  });
  mockDeliveryEvidence();
  jest
    .mocked(useDetectionFindings)
    .mockReturnValue(
      queryTestResult([
        finding(8),
        finding(7, false),
        finding(4),
        finding(3),
        { ...finding(3), _id: 'other group' },
      ]),
    );
  renderHistory();
  const time = (value: string) => new Date(value).toLocaleString();
  const notice = screen.getByRole('alert');
  expect(notice).toHaveTextContent('Some old logs may not have been checked');
  // Two checks in a row make one period.
  expect(notice).toHaveTextContent(
    `${time(minute(7))} to ${time(minute(8))}${time(minute(2))} to ${time(minute(4))}`,
  );
  const onFinding = screen.getAllByText(/^This check reached the search limit/);
  expect(onFinding).toHaveLength(4);
  expect(onFinding[0]).toHaveTextContent(
    `arrived from ${time(minute(7))} to ${time(minute(8))} and were written before ${time('2026-10-06T09:00:00Z')} may not have been checked`,
  );
});

it('says nothing about times for findings from an older release', () => {
  renderHistory();
  expect(screen.queryByText(/^This rule counts/)).not.toBeInTheDocument();
});

const missed = {
  _id: 'gap1',
  from: '2026-10-06T06:00:00Z',
  to: '2026-10-06T10:00:00Z',
  checkedTo: '2026-10-06T08:00:00Z',
  leftOut: [],
  matches: 0,
};
it('shows how far a missed period has been checked', () => {
  jest.mocked(useDetectionGaps).mockReturnValue(queryTestResult([missed]));
  renderHistory();
  expect(screen.getByText('This rule missed some checks')).toBeInTheDocument();
  expect(
    screen.getByText(
      new RegExp(
        `checked up to ${new Date(missed.checkedTo).toLocaleString()}`,
      ),
    ),
  ).toBeInTheDocument();
});
it('names a time that was never checked, also after the rest is done', () => {
  jest.mocked(useDetectionGaps).mockReturnValue(
    queryTestResult([
      {
        ...missed,
        checkedTo: missed.to,
        finishedAt: '2026-10-06T10:05:00Z',
        leftOut: [
          {
            from: '2026-10-06T07:00:00Z',
            to: '2026-10-06T07:05:00Z',
            reason: 'too_large',
          },
        ],
      },
    ]),
  );
  renderHistory();
  expect(
    screen.getByText(/one window reads more than a search may/),
  ).toBeInTheDocument();
});
it('says nothing about a missed period that was checked completely', () => {
  jest
    .mocked(useDetectionGaps)
    .mockReturnValue(
      queryTestResult([
        { ...missed, checkedTo: missed.to, finishedAt: missed.to },
      ]),
    );
  renderHistory();
  expect(
    screen.queryByText('This rule missed some checks'),
  ).not.toBeInTheDocument();
});
it('describes a finding from a late check by its windows', () => {
  mockDeliveryEvidence({
    finding: {
      counts: 1,
      lastValues: [{ startTime: '2026-10-06T07:00:00Z', count: 9 }],
      gap: {
        id: 'gap1',
        ruleChanged: true,
        firstMatch: '2026-10-06T07:00:00Z',
        lastMatch: '2026-10-06T07:00:00Z',
      },
    },
  });
  renderHistory();
  expect(screen.getByText(/One window matched/)).toBeInTheDocument();
  expect(screen.getByText(/it was checked as it is now/)).toBeInTheDocument();
  expect(screen.queryByText(/value 9/)).not.toBeInTheDocument();
});
