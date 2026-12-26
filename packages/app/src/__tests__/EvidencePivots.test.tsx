import { screen } from '@testing-library/react';

import type { TimelineEntry } from '@/cases/api';
import { EvidencePivots } from '@/cases/EvidencePivots';

import '@/setupTests';

jest.mock('@/source', () => ({
  useSources: () => ({
    data: [
      {
        id: 's1',
        name: 'Owned hot logs',
        kind: 'log',
        connection: 'c1',
        from: { databaseName: 'owned', tableName: 'logs' },
      },
    ],
    isLoading: false,
    error: null,
  }),
}));

const entry = (over: Partial<TimelineEntry> = {}): TimelineEntry => ({
  available: true,
  sourceId: 's1',
  eventId: 'e1',
  observedAt: null,
  note: null,
  addedAt: '2026-09-09T12:00:00.000Z',
  event: { ServiceName: 'api' },
  provenance: {
    sourceSnapshot: {
      connectionId: 'c1',
      databaseName: 'owned',
      tableName: 'logs',
      kind: 'log',
    },
  },
  ...over,
});

it.each([null, 'not-a-time'])(
  'explains an unknown time window and withholds executable entity links (%s)',
  observedAt => {
    renderWithMantine(<EvidencePivots entry={entry({ observedAt })} />);
    expect(
      screen.queryByRole('link', { name: 'Find ServiceName: api' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Related-event search is unavailable because its time window is unknown.',
      ),
    ).toBeInTheDocument();
  },
);

it('opens related events in the known evidence window', () => {
  renderWithMantine(
    <EvidencePivots
      entry={entry({ observedAt: '2026-09-09T10:00:00.000Z' })}
    />,
  );
  const url = new URL(
    screen
      .getByRole('link', { name: 'Find ServiceName: api' })
      .getAttribute('href')!,
    'http://test',
  );
  expect(url.searchParams.get('from')).toBe(
    String(Date.parse('2026-09-09T10:00:00.000Z') - 300000),
  );
  expect(url.searchParams.get('to')).toBe(
    String(Date.parse('2026-09-09T10:00:00.000Z') + 300000),
  );
});

it('preserves the saved window despite unknown evidence time', () => {
  renderWithMantine(
    <EvidencePivots
      entry={entry({
        provenance: {
          searchContext: {
            from: 1000,
            to: 2000,
            where: 'error',
            whereLanguage: 'lucene',
          },
        },
      })}
    />,
  );
  const url = new URL(
    screen
      .getByRole('link', { name: 'Find ServiceName: api' })
      .getAttribute('href')!,
    'http://test',
  );
  expect(url.searchParams.get('from')).toBe('1000');
  expect(url.searchParams.get('to')).toBe('2000');
  expect(
    screen.queryByText(
      'Related-event search is unavailable because its time window is unknown.',
    ),
  ).not.toBeInTheDocument();
});
