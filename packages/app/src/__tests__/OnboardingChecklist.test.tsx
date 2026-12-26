import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import OnboardingChecklist from '@/OnboardingChecklist';

import '@/setupTests';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  NOW: Date.parse('2026-10-10T00:00:00Z'),
}));

type Answer = { data: unknown; isLoading: boolean };
let mockAnswers: Record<'team' | 'connections' | 'sources' | 'rows', Answer>;

jest.mock('@/api', () => ({
  __esModule: true,
  default: { useTeam: () => mockAnswers.team },
}));
jest.mock('@/connection', () => ({
  useConnections: () => mockAnswers.connections,
}));
jest.mock('@/source', () => ({ useSources: () => mockAnswers.sources }));
jest.mock('@/hooks/useChartConfig', () => ({
  useQueriedChartConfig: () => mockAnswers.rows,
}));

const onAddDataClick = jest.fn();

/** Shows the real list for a team, with these answers from the server. */
function show({
  createdAt = '2026-10-09T00:00:00Z',
  rows = 0,
  hasSource = true,
  loading,
}: {
  createdAt?: string;
  rows?: number;
  hasSource?: boolean;
  loading?: keyof typeof mockAnswers;
} = {}) {
  const from = { databaseName: 'default', tableName: 'otel_logs' };
  const known = (data: unknown) => ({ data, isLoading: false });
  mockAnswers = {
    team: known({ createdAt }),
    connections: known([{ id: 'c' }]),
    sources: known(hasSource ? [{ id: 's', connection: 'c', from }] : []),
    rows: known({ data: [{ total_rows: rows }] }),
  };
  if (loading) mockAnswers[loading] = { data: undefined, isLoading: true };
  renderWithMantine(<OnboardingChecklist onAddDataClick={onAddDataClick} />);
}

beforeEach(() => {
  localStorage.clear();
  onAddDataClick.mockClear();
});

it('shows a new team what is left to do', async () => {
  show();
  expect(screen.getByText('Get started')).toBeInTheDocument();
  expect(screen.getByText('2/3')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Add Data/ }));
  expect(onAddDataClick).toHaveBeenCalledTimes(1);
});

it('leads to the team settings for a step that is done there', () => {
  show({ hasSource: false });
  expect(screen.getByText('1/3')).toBeInTheDocument();
  expect(
    screen.getByRole('link', { name: /Create Data Sources/ }),
  ).toHaveAttribute('href', '/team');
});

it('can be folded', async () => {
  show();
  await userEvent.click(screen.getByRole('button', { name: 'Hide the steps' }));
  expect(
    screen.getByRole('button', { name: 'Show the steps' }),
  ).toHaveAttribute('aria-expanded', 'false');
});

it.each(['team', 'connections', 'sources', 'rows'] as const)(
  'stays hidden while the answer about the %s is on its way',
  loading => {
    show({ loading });
    expect(screen.queryByText('Get started')).not.toBeInTheDocument();
  },
);

it('stays hidden when every step is done', () => {
  show({ rows: 5 });
  expect(screen.queryByText('Get started')).not.toBeInTheDocument();
});

it('stays hidden for a team that is older than three days', () => {
  show({ createdAt: '2026-10-01T00:00:00Z' });
  expect(screen.queryByText('Get started')).not.toBeInTheDocument();
});
