import { SourceSchema } from '@hyperdx/common-utils/dist/types';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { CaseFinding } from '@/cases/api';
import { CaseFindings } from '@/cases/CaseFindings';
import { useClock } from '@/detections/useClock';
import { useSources } from '@/source';
import { queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

jest.mock('@/source', () => ({ useSources: jest.fn() }));

function Findings({ findings }: { findings: CaseFinding[] }) {
  const clock = useClock(Date.parse('2026-10-16T12:00:00Z'));
  return <CaseFindings findings={findings} clock={clock} />;
}

const openDetails = () =>
  userEvent.click(screen.getByRole('button', { name: /^All details/ }));

const finding = {
  alertId: 'a',
  sourceId: 's',
  name: 'Finding',
  version: 1,
  addedAt: '2026-10-06T00:00:00Z',
  sourceSnapshot: {
    connectionId: 'c',
    databaseName: 'd',
    tableName: 't',
    kind: 'log',
  },
  searchContext: {
    from: 1000,
    to: 2000,
    where: 'denied',
    whereLanguage: 'lucene' as const,
  },
};

it('shows a pending source lookup as loading before offering a related query', () => {
  jest
    .mocked(useSources)
    .mockReturnValue(
      queryTestResult<NonNullable<ReturnType<typeof useSources>['data']>>(
        undefined,
        undefined,
        true,
      ),
    );
  renderWithMantine(<Findings findings={[finding]} />);
  expect(screen.getByText('Loading related source…')).toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Search these events' }),
  ).not.toBeInTheDocument();
});

it('withholds the query link after its source changes storage', () => {
  jest.mocked(useSources).mockReturnValue(
    queryTestResult([
      SourceSchema.parse({
        id: 's',
        name: 'Logs',
        kind: 'log',
        connection: 'c',
        timestampValueExpression: 'Timestamp',
        defaultTableSelectExpression: 'Body',
        from: { databaseName: 'd', tableName: 'replacement' },
      }),
    ]),
  );
  renderWithMantine(<Findings findings={[finding]} />);
  expect(screen.getByText(/points to different storage/)).toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Search these events' }),
  ).not.toBeInTheDocument();
});

it('keeps an extreme reference-API range readable without inventing a date', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  renderWithMantine(
    <Findings
      findings={[
        {
          ...finding,
          searchContext: {
            ...finding.searchContext,
            from: 9000000000000000,
            to: 9000000000060000,
          },
        },
      ]}
    />,
  );
  expect(screen.getByText('Saved window unavailable')).toBeInTheDocument();
});

it('does not describe a current-rule reference as an evaluated window', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  renderWithMantine(<Findings findings={[finding]} />);
  expect(screen.getByText('Time window')).toBeInTheDocument();
  expect(screen.getByText('Added rule')).toBeInTheDocument();
  expect(screen.getByText(/as it was when added here/)).toBeInTheDocument();
  expect(screen.queryByText('Checked')).not.toBeInTheDocument();
  expect(screen.queryByText('Fired')).not.toBeInTheDocument();
});

it('labels historical counts as breach windows rather than observed values', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  renderWithMantine(
    <Findings
      findings={[
        {
          ...finding,
          alertHistoryId: 'history',
          state: 'ALERT',
          counts: 2,
          fired: false,
          executionStatus: 'needs_reconciliation',
        },
      ]}
    />,
  );
  expect(screen.getByText('2 time windows')).toBeInTheDocument();
  expect(screen.getByText('Unknown')).toBeInTheDocument();
  expect(screen.getByText(/^Not written by this check/)).toBeInTheDocument();
});

it('keeps measured values distinct from breached windows and displays the saved predicate without a live source', async () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  const historical = {
    ...finding,
    alertHistoryId: 'history',
    counts: 1,
    lastValues: [{ startTime: '2026-10-16T08:54:00.000Z', count: 9 }],
    ruleSnapshot: {
      name: 'Original rule',
      threshold: 8,
      thresholdType: 'above',
      interval: '1m',
      numConsecutiveWindows: 1,
    },
    searchContext: {
      ...finding.searchContext,
      where: "SeverityText = 'error'",
      whereLanguage: 'sql' as const,
    },
  };
  renderWithMantine(<Findings findings={[historical]} />);
  expect(screen.getByText('1 time window')).toBeInTheDocument();
  expect(screen.getByText('9')).toBeInTheDocument();
  expect(screen.getByText('Measured value in 1 min')).toBeInTheDocument();
  expect(screen.getByText('Rule fires at 8 or more')).toBeInTheDocument();
  expect(screen.getByText("SeverityText = 'error'")).toBeInTheDocument();
  await openDetails();
  expect(
    screen.getByText('9 from 2026-10-16T08:54:00.000Z'),
  ).toBeInTheDocument();
  expect(screen.getByText('Original rule')).toBeInTheDocument();
  expect(
    screen.getByText('1970-01-01T00:00:01.000Z to 1970-01-01T00:00:02.000Z'),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Search these events' }),
  ).not.toBeInTheDocument();
});

it('does not replace missing measured values with the breached-window count', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  renderWithMantine(
    <Findings
      findings={[{ ...finding, alertHistoryId: 'history', counts: 3 }]}
    />,
  );
  expect(screen.getByText('Measured value not kept')).toBeInTheDocument();
  expect(screen.queryByText('3')).not.toBeInTheDocument();
});

it('reopens evaluated SELECT aliases with the original source, predicate, filters and UTC window', async () => {
  jest.mocked(useSources).mockReturnValue(
    queryTestResult([
      SourceSchema.parse({
        id: 's',
        name: 'Logs',
        kind: 'log',
        connection: 'c',
        timestampValueExpression: 'Timestamp',
        defaultTableSelectExpression: 'Body',
        from: { databaseName: 'd', tableName: 't' },
      }),
    ]),
  );
  const context = {
    ...finding.searchContext,
    where: "action = 'failed-login'",
    whereLanguage: 'sql' as const,
    select: 'Body AS action',
    filters: '[{"type":"sql","condition":"SeverityText = \'WARN\'"}]',
  };
  renderWithMantine(
    <Findings findings={[{ ...finding, searchContext: context }]} />,
  );
  await openDetails();
  expect(screen.getByText(context.select)).toBeInTheDocument();
  expect(screen.getByText(context.filters)).toBeInTheDocument();
  const href = screen
    .getByRole('link', { name: 'Search these events' })
    .getAttribute('href');
  const params = new URL(href ?? '', 'http://test').searchParams;
  expect(params.get('source')).toBe('s');
  expect(params.get('from')).toBe('1000');
  expect(params.get('to')).toBe('2000');
  expect(params.get('whereLanguage')).toBe('sql');
  expect(params.get('where')).toBe(context.where);
  expect(params.get('select')).toBe(context.select);
  expect(params.get('filters')).toBe(context.filters);
});

it('offers two entity-scoped correlation candidate queries with the retained first-stage lookback', () => {
  jest.mocked(useSources).mockReturnValue(
    queryTestResult([
      SourceSchema.parse({
        id: 's',
        name: 'Logs',
        kind: 'log',
        connection: 'c',
        timestampValueExpression: 'Timestamp',
        defaultTableSelectExpression: 'Body',
        from: { databaseName: 'd', tableName: 't' },
      }),
    ]),
  );
  const first = {
    ...finding.searchContext,
    from: 600000,
    to: 960000,
    where: "action = 'failed-login'",
    whereLanguage: 'sql' as const,
    select: 'Body AS action',
    filters: '[{"type":"sql","condition":"toString(actor) = \'alice\'"}]',
  };
  const second = {
    ...first,
    from: 900000,
    where: 'action:"login-success"',
    whereLanguage: 'lucene' as const,
  };
  renderWithMantine(
    <Findings
      findings={[
        {
          ...finding,
          alertHistoryId: 'history',
          sourceSnapshot: {
            ...finding.sourceSnapshot,
            timestampValueExpression: 'Timestamp',
          },
          correlationContext: {
            shape: 'ordered-pair.v1',
            withinMinutes: 5,
            entityExpression: 'actor',
            secondWhere: second.where,
            secondWhereLanguage: 'lucene',
            entityValue: 'alice',
            first,
            second,
          },
        },
      ]}
    />,
  );
  for (const [label, expected] of [
    ['Search first-stage candidates', first],
    ['Search second-stage candidates', second],
  ] as const) {
    const params = new URL(
      screen.getByRole('link', { name: label }).getAttribute('href') ?? '',
      'http://test',
    ).searchParams;
    expect(params.get('source')).toBe('s');
    expect(params.get('from')).toBe(String(expected.from));
    expect(params.get('to')).toBe(String(expected.to));
    expect(params.get('where')).toBe(expected.where);
    expect(params.get('whereLanguage')).toBe(expected.whereLanguage);
    expect(params.get('filters')).toBe(expected.filters);
    expect(params.get('select')).toBe(expected.select);
    expect(params.get('isLive')).toBe('false');
  }
  expect(
    screen.queryByRole('link', { name: 'Search these events' }),
  ).not.toBeInTheDocument();
  expect(screen.getByText(/5-minute lookback/)).toBeInTheDocument();
  expect(
    screen.getByText(/do not reconstruct exact matched pairs/),
  ).toBeInTheDocument();
});

it.each([
  ['ALERT', 'Fired'],
  ['PENDING', 'Pending'],
  ['OK', 'Did not fire'],
  ['INSUFFICIENT_DATA', 'No data'],
  [undefined, 'Result not kept'],
])('shows the kept state %s as "%s"', (state, label) => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  renderWithMantine(
    <Findings findings={[{ ...finding, alertHistoryId: 'history', state }]} />,
  );
  expect(screen.getByText(label)).toBeInTheDocument();
});

it('writes the window for people, with its time zone', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  const searchContext = {
    ...finding.searchContext,
    from: Date.parse('2026-01-05T15:00:00Z'),
    to: Date.parse('2026-01-05T15:05:00Z'),
  };
  renderWithMantine(<Findings findings={[{ ...finding, searchContext }]} />);
  expect(screen.getByText(/Jan 5, 10:00 AM to 10:05 AM/)).toBeInTheDocument();
  // The offset is the one of that day, not the one of today.
  expect(screen.getByText('New York time, GMT-5')).toBeInTheDocument();
});

it('puts the newest finding first and keeps older ones one press away', async () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  const findings = [1, 2, 3, 4, 5].map(hour => ({
    ...finding,
    alertHistoryId: `history-${hour}`,
    name: `Finding ${hour}`,
    searchContext: {
      ...finding.searchContext,
      from: hour * 3_600_000,
      to: hour * 3_600_000 + 60_000,
    },
  }));
  renderWithMantine(<Findings findings={findings} />);
  const names = () =>
    screen.getAllByRole('article').map(card => card.getAttribute('aria-label'));
  expect(names()).toEqual(['Finding 5', 'Finding 4', 'Finding 3']);
  await userEvent.click(
    screen.getByRole('button', { name: 'Show 2 more findings' }),
  );
  expect(names()).toHaveLength(5);
});

it('keeps the time of the check apart from the times of its events', () => {
  jest.mocked(useSources).mockReturnValue(queryTestResult([]));
  const checked = {
    ...finding,
    alertHistoryId: 'late',
    name: 'Late logs',
    evaluatedAt: '2026-10-16T09:00:00.000Z',
    searchContext: {
      ...finding.searchContext,
      from: Date.parse('2026-10-14T06:10:00Z'),
      to: Date.parse('2026-10-16T09:00:00Z'),
    },
  };
  const earlier = {
    ...checked,
    alertHistoryId: 'earlier',
    name: 'Earlier check',
    evaluatedAt: '2026-10-16T08:00:00.000Z',
    searchContext: {
      ...checked.searchContext,
      to: Date.parse('2026-10-16T11:00:00Z'),
    },
  };
  renderWithMantine(<Findings findings={[earlier, checked]} />);

  const [first, second] = screen.getAllByRole('article');
  expect(first).toHaveAccessibleName('Late logs');
  expect(second).toHaveAccessibleName('Earlier check');
  expect(within(first).getByText('Checked')).toBeInTheDocument();
  expect(within(first).getByText(/^Oct 16, 5:00 AM/)).toBeInTheDocument();
  expect(within(first).getByText('Events from')).toBeInTheDocument();
  expect(
    within(first).getByText(/^Oct 14, 2:10 AM to Oct 16, 5:00 AM/),
  ).toBeInTheDocument();
});

describe('checks that fired and checks that did not', () => {
  const at = (minute: number, state: string) => ({
    ...finding,
    alertHistoryId: `history-${minute}`,
    name: `${state} ${minute}`,
    state,
    evaluatedAt: `2026-10-16T08:0${minute}:00.000Z`,
  });
  beforeEach(() =>
    jest.mocked(useSources).mockReturnValue(queryTestResult([])),
  );

  it('puts the one that fired on top of newer ones that did not', () => {
    renderWithMantine(
      <Findings
        findings={[at(1, 'ALERT'), at(2, 'OK'), at(3, 'OK'), at(4, 'PENDING')]}
      />,
    );
    const cards = screen.getAllByRole('article');
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveAccessibleName('ALERT 1');
    expect(cards[1]).toHaveAccessibleName('PENDING 4');
    expect(
      screen.getByRole('heading', { name: 'What fired' }),
    ).toBeInTheDocument();
    // Nothing was to be sent for the others, so nothing is missing there.
    expect(screen.getAllByText('Message')).toHaveLength(1);
  });

  it('says who wrote the message, not that it arrived', () => {
    renderWithMantine(
      <Findings findings={[{ ...at(1, 'ALERT'), fired: true }]} />,
    );
    expect(screen.getByText('Written by this check')).toBeInTheDocument();
  });

  it('does not say "What fired" when nothing fired', () => {
    renderWithMantine(<Findings findings={[at(1, 'OK'), finding]} />);
    expect(
      screen.getByRole('heading', { name: 'Findings' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('What fired')).not.toBeInTheDocument();
  });

  it('says that a rule held the message back', () => {
    renderWithMantine(
      <Findings findings={[{ ...at(1, 'ALERT'), suppressed: true }]} />,
    );
    expect(
      screen.getByText('Held back by a suppression rule'),
    ).toBeInTheDocument();
  });
});
