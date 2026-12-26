import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import api from '@/api';
import CasePage from '@/CasePage';
import {
  type CaseSummary,
  type CaseTimeline,
  useCase,
  useCaseTimeline,
} from '@/cases/api';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@/setupTests';

jest.mock('next/router', () => ({
  useRouter: () => ({ query: { caseId: 'case' } }),
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useInstallation: jest.fn() },
}));
jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('@/components/PageHeader', () => ({
  PageHeader: ({
    leading,
    actions,
  }: {
    leading: React.ReactNode;
    actions: React.ReactNode;
  }) => (
    <div>
      {leading}
      {actions}
    </div>
  ),
}));
jest.mock('@/cases/api', () => ({
  useCase: jest.fn(() => ({
    data: { _id: 'case', name: 'Case', status: 'open', findings: [] },
    isLoading: false,
  })),
  useCaseTimeline: jest.fn(() => ({
    data: { caseId: 'case', total: 0, entries: [], partial: false },
    isLoading: false,
  })),
  useCaseEvidenceMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateCase: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock('@/source', () => ({ useSources: () => ({ data: [] }) }));
jest.mock('@/useConfirm', () => ({ useConfirm: () => jest.fn() }));
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(api.useInstallation).mockReturnValue({
    data: {
      isTeamExisting: true,
      oidc: { enabled: false, providerName: '' },
      cases: 'full',
    },
  } as ReturnType<typeof api.useInstallation>);
});
it('withholds editing, archive attachment and export from viewers', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', can: () => false, isLoading: false });
  renderWithMantine(<CasePage />);
  expect(
    screen.queryByRole('button', { name: 'Edit' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^Status/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Add archive evidence' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Export evidence' }),
  ).not.toBeInTheDocument();
});
it('offers analyst edit and export controls', async () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'analyst', can: () => true, isLoading: false });
  renderWithMantine(<CasePage />);
  // Editing sits behind a button.
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(
    await screen.findByRole('button', { name: 'Save investigation' }),
  ).toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  expect(
    screen.getByRole('button', { name: 'Status: Open. Change it' }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Add archive evidence' }),
  ).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Export evidence' })).toHaveAttribute(
    'href',
    '/api/cases/case/export',
  );
});

it('does not request timeline or offer guarded actions in the supported historical scope', () => {
  jest.mocked(api.useInstallation).mockReturnValue({
    data: {
      isTeamExisting: true,
      oidc: { enabled: false, providerName: '' },
      cases: 'historical-findings',
    },
  } as ReturnType<typeof api.useInstallation>);
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', can: () => true, isLoading: false });
  renderWithMantine(<CasePage />);
  expect(useCaseTimeline).toHaveBeenCalledWith(undefined);
  expect(
    screen.queryByRole('button', { name: 'Edit' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^Status/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Add archive evidence' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Export evidence' }),
  ).not.toBeInTheDocument();
});

it('does not read case data before a supported capability is known', () => {
  jest
    .mocked(api.useInstallation)
    .mockReturnValue({ isLoading: true } as ReturnType<
      typeof api.useInstallation
    >);
  renderWithMantine(<CasePage />);
  expect(useCase).toHaveBeenCalledWith(undefined);
  expect(useCaseTimeline).toHaveBeenCalledWith(undefined);
});

it('offers supported hot notes and export without archive or removal controls', () => {
  jest
    .mocked(api.useInstallation)
    .mockReturnValue({ data: { cases: 'hot-evidence' } } as ReturnType<
      typeof api.useInstallation
    >);
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', can: () => true, isLoading: false });
  jest.mocked(useCaseTimeline).mockReturnValue({
    data: {
      caseId: 'case',
      total: 1,
      entries: [
        {
          sourceId: 'source',
          eventId: 'missing',
          addedAt: '2026-10-17T10:00:00Z',
          available: false,
          note: 'Retained',
          observedAt: null,
          unavailableReason: 'not_found',
        },
      ],
      partial: true,
      resolved: 0,
      unavailable: 1,
    },
  } as ReturnType<typeof useCaseTimeline>);
  renderWithMantine(<CasePage />);
  expect(
    screen.getByRole('button', { name: /^Edit note/ }),
  ).toBeInTheDocument();
  expect(screen.getByText('Retained')).toBeInTheDocument();
  expect(
    screen.getByText('No matching event was found in storage.'),
  ).toBeInTheDocument();
  expect(useCaseTimeline).toHaveBeenCalledWith('case');
  expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Export evidence' })).toHaveAttribute(
    'href',
    '/api/cases/case/export',
  );
  expect(
    screen.queryByRole('button', { name: 'Add archive evidence' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^Remove/ }),
  ).not.toBeInTheDocument();
});

describe('a page that could not be read', () => {
  const offline = new Error('offline');
  const notFound = () =>
    Object.assign(new Error('Request failed with status code 404'), {
      response: { status: 404 },
    });
  beforeEach(() =>
    jest
      .mocked(usePermissions)
      .mockReturnValue({ role: 'owner', can: () => true, isLoading: false }),
  );

  it('says that the evidence did not load instead of showing none', async () => {
    const failed = queryTestResult<CaseTimeline>(undefined, offline);
    jest.mocked(useCaseTimeline).mockReturnValueOnce(failed);
    renderWithMantine(<CasePage />);
    expect(screen.getByText('Could not load the evidence')).toBeInTheDocument();
    expect(screen.queryByText('No evidence yet')).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry investigation' }),
    );
    expect(failed.refetch).toHaveBeenCalled();
  });

  it('says that an investigation is not there, and offers no export of it', () => {
    jest
      .mocked(useCase)
      .mockReturnValueOnce(queryTestResult<CaseSummary>(undefined, notFound()));
    jest
      .mocked(useCaseTimeline)
      .mockReturnValueOnce(
        queryTestResult<CaseTimeline>(undefined, notFound()),
      );
    renderWithMantine(<CasePage />);
    expect(screen.getByText(/It may have been deleted/)).toBeInTheDocument();
    expect(screen.queryByText(/status code/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Export evidence' }),
    ).not.toBeInTheDocument();
  });

  it('keeps what was read before, but says that it is old', () => {
    const known: CaseSummary = {
      _id: 'case',
      name: 'Known case',
      status: 'open',
      evidence: [],
      updatedAt: '2026-10-17T10:00:00Z',
    };
    jest.mocked(useCase).mockReturnValueOnce(queryTestResult(known, offline));
    renderWithMantine(<CasePage />);
    expect(screen.getByText('This page is not up to date')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Known case' }),
    ).toBeInTheDocument();
  });
});
