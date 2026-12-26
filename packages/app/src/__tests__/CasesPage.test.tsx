import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { type CaseSummary, useCases, useCreateCase } from '@/cases/api';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';
import CasesPage from '@/CasesPage';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@/setupTests';

jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/cases/useCaseCapabilities', () => ({
  useCaseCapabilities: jest.fn(),
}));

jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('@/components/PageHeader', () => ({
  PageHeader: ({
    title,
    actions,
  }: {
    title: string;
    actions: React.ReactNode;
  }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
}));
jest.mock('nuqs', () => {
  const { useState } = jest.requireActual<typeof import('react')>('react');
  return {
    ...jest.requireActual('nuqs'),
    useQueryState: (_key: string, parser?: { defaultValue?: unknown }) => {
      const [value, setValue] = useState(parser?.defaultValue ?? null);
      return [value, setValue];
    },
  };
});
jest.mock('@/cases/api', () => ({
  useCases: jest.fn(),
  useCreateCase: jest.fn(),
}));
beforeEach(() => {
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: true,
    hotEvidence: true,
    full: true,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'analyst', can: () => true, isLoading: false });
  jest.mocked(useCases).mockReturnValue(queryTestResult<CaseSummary[]>());
  jest.mocked(useCreateCase).mockReturnValue(mutationTestResult(jest.fn()));
});
it('does not request a case list in an unavailable installation', () => {
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: false,
    hotEvidence: false,
    full: false,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  renderWithMantine(<CasesPage />);
  expect(useCases).toHaveBeenLastCalledWith(false);
  expect(
    screen.queryByRole('button', { name: 'Create investigation' }),
  ).not.toBeInTheDocument();
});
it('describes only finding references in the supported scope', () => {
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: true,
    hotEvidence: false,
    full: false,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  jest.mocked(useCases).mockReturnValue(queryTestResult([]));
  renderWithMantine(<CasesPage />);
  expect(
    screen.getByText('Create one, or add a finding from a detection.'),
  ).toBeInTheDocument();
});
it('lets viewers read investigations without showing create controls', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', can: () => false, isLoading: false });
  renderWithMantine(<CasesPage />);
  expect(
    screen.queryByRole('button', { name: 'Create investigation' }),
  ).not.toBeInTheDocument();
});
it('shows failed list requests separately from an empty investigation list', () => {
  jest
    .mocked(useCases)
    .mockReturnValue(
      queryTestResult<CaseSummary[]>(undefined, new Error('offline')),
    );
  renderWithMantine(<CasesPage />);
  expect(screen.getByText('Could not load investigations')).toBeInTheDocument();
  expect(screen.queryByText('No investigations yet')).not.toBeInTheDocument();
});
it('lets an operator retry a failed investigation request', () => {
  const result = queryTestResult<CaseSummary[]>(
    undefined,
    new Error('offline'),
  );
  jest.mocked(useCases).mockReturnValue(result);
  renderWithMantine(<CasesPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry investigations' }));
  expect(result.refetch).toHaveBeenCalledTimes(1);
});
it('keeps a failed create visible without clearing the name', async () => {
  jest.mocked(useCreateCase).mockReturnValue(
    mutationTestResult(jest.fn(), {
      error: new Error('denied'),
      variables: { name: 'Login incident' },
    }),
  );
  renderWithMantine(<CasesPage />);
  await userEvent.click(
    screen.getByRole('button', { name: 'Create investigation' }),
  );
  fireEvent.change(await screen.findByLabelText('Name'), {
    target: { value: 'Login incident' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(
    screen.getByText('Could not create investigation'),
  ).toBeInTheDocument();
  expect(screen.getByLabelText('Name')).toHaveValue('Login incident');
});

describe('the list', () => {
  const item = (
    name: string,
    status: CaseSummary['status'],
    over: Partial<CaseSummary> = {},
  ): CaseSummary => ({
    _id: name,
    name,
    status,
    evidence: [],
    findings: [],
    updatedAt: '2026-10-06T10:00:00Z',
    ...over,
  });
  const finding = {
    alertId: 'a',
    name: 'Repeated failed sign-ins',
    version: 1,
    addedAt: '2026-10-06T10:00:00Z',
    searchContext: {
      from: 1000,
      to: 2000,
      where: '',
      whereLanguage: 'sql' as const,
    },
  };

  beforeEach(() =>
    jest.mocked(useCases).mockReturnValue(
      queryTestResult([
        item('Old malware', 'closed'),
        item('Sign-ins', 'in_progress', {
          evidence: [{ sourceId: 's', eventId: 'e' }],
          findings: [finding, finding],
        }),
        item('Phishing', 'open', { summary: 'Three people opened the link' }),
      ]),
    ),
  );

  it('puts what is still open first', () => {
    renderWithMantine(<CasesPage />);
    expect(
      screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent),
    ).toEqual(['Open 1', 'In progress 1', 'Closed 1']);
    const row = screen.getByTestId('case-row-Sign-ins');
    // One rule that fired twice is named once.
    expect(within(row).getByText('Repeated failed sign-ins')).toBeVisible();
    expect(within(row).getByText('1 event')).toBeVisible();
  });

  it('finds by name, summary and rule, and filters by status', async () => {
    renderWithMantine(<CasesPage />);
    const search = screen.getByRole('textbox', {
      name: 'Search investigations',
    });
    await userEvent.type(search, 'opened the link');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    await userEvent.clear(search);
    await userEvent.type(search, 'failed sign-ins');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: /^Closed/ }));
    expect(screen.getByText('No matching investigations')).toBeInTheDocument();
  });
});
