import { SourceSchema } from '@hyperdx/common-utils/dist/types';
import { screen } from '@testing-library/react';

import type { CaseFinding } from '@/cases/api';
import { CaseFindings } from '@/cases/CaseFindings';
import { useClock } from '@/detections/useClock';
import { useSources } from '@/source';
import { queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/source', () => ({ useSources: jest.fn() }));

function Findings({ findings }: { findings: CaseFinding[] }) {
  const clock = useClock(Date.parse('2026-10-16T12:00:00Z'));
  return <CaseFindings findings={findings} clock={clock} />;
}
const context = {
  from: 600000,
  to: 960000,
  where: 'failed',
  whereLanguage: 'sql' as const,
  filters: '[]',
};
const correlation = {
  shape: 'same-entity-window.v1' as const,
  withinMinutes: 5,
  entityExpression: 'actor',
  secondWhere: 'success',
  secondWhereLanguage: 'sql' as const,
};
const finding: CaseFinding = {
  alertId: 'alert',
  alertHistoryId: 'history',
  sourceId: 'source',
  name: 'Evaluated correlation',
  version: 3,
  addedAt: '2026-10-07T10:00:00Z',
  searchContext: context,
  ruleSnapshot: { correlation },
  sourceSnapshot: {
    connectionId: 'connection',
    databaseName: 'owned',
    tableName: 'otel_logs',
    kind: 'log',
    timestampValueExpression: 'Timestamp',
  },
  correlationContext: {
    ...correlation,
    entityValue: 'alice',
    first: context,
    second: { ...context, from: 900000, where: 'success' },
  },
};
function ownedSource(timestampValueExpression = 'Timestamp') {
  return SourceSchema.parse({
    id: 'source',
    name: 'Owned logs',
    kind: 'log',
    connection: 'connection',
    from: { databaseName: 'owned', tableName: 'otel_logs' },
    timestampValueExpression,
    defaultTableSelectExpression: 'Body',
  });
}
beforeEach(() =>
  jest.mocked(useSources).mockReturnValue(queryTestResult([ownedSource()])),
);

it('withholds candidate queries when the evaluated entity is unknown', () => {
  renderWithMantine(
    <Findings
      findings={[
        {
          ...finding,
          correlationContext: {
            ...correlation,
            entityValue: null,
            first: context,
            second: context,
          },
        },
      ]}
    />,
  );
  expect(
    screen.getByText(/evaluated entity is unavailable/),
  ).toBeInTheDocument();
  expect(screen.queryAllByRole('link')).toHaveLength(0);
});

it('does not reinterpret an older correlation as a one-stage finding query', () => {
  renderWithMantine(
    <Findings findings={[{ ...finding, correlationContext: undefined }]} />,
  );
  expect(
    screen.getByText(/evaluated two-stage query is unavailable/),
  ).toBeInTheDocument();
  expect(screen.queryAllByRole('link')).toHaveLength(0);
});

it('withholds queries after the current Source clock changes', () => {
  jest
    .mocked(useSources)
    .mockReturnValue(queryTestResult([ownedSource('ReplacementTime')]));
  renderWithMantine(<Findings findings={[finding]} />);
  expect(
    screen.getByText(/different storage, signal or clock/),
  ).toBeInTheDocument();
  expect(screen.queryAllByRole('link')).toHaveLength(0);
});

it('withholds queries when the evaluated Source clock was never retained', () => {
  renderWithMantine(
    <Findings
      findings={[
        {
          ...finding,
          sourceSnapshot: {
            connectionId: 'connection',
            databaseName: 'owned',
            tableName: 'otel_logs',
            kind: 'log',
          },
        },
      ]}
    />,
  );
  expect(screen.queryAllByRole('link')).toHaveLength(0);
});
