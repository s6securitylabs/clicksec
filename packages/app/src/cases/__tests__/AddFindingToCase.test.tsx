import { fireEvent, screen } from '@testing-library/react';

import { AddFindingToCase } from '@/cases/AddFindingToCase';
import { useAttachCaseFinding, useCases, useCreateCase } from '@/cases/api';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

jest.mock('@/cases/api', () => ({
  useAttachCaseFinding: jest.fn(),
  useCases: jest.fn(),
  useCreateCase: jest.fn(),
}));
jest.mock('@/cases/useCaseCapabilities', () => ({
  useCaseCapabilities: jest.fn(),
}));
beforeEach(() =>
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: true,
    hotEvidence: true,
    full: true,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
);

it('creates a case and adds a bounded finding window without inventing event evidence', async () => {
  const attach = jest.fn();
  jest.mocked(useCases).mockReturnValue(queryTestResult([]));
  jest.mocked(useAttachCaseFinding).mockReturnValue(mutationTestResult(attach));
  const create = jest.fn<
    void,
    Parameters<ReturnType<typeof useCreateCase>['mutate']>
  >((input, options) =>
    options?.onSuccess?.(
      {
        data: {
          _id: 'case-1',
          name: input.name,
          status: 'open',
          evidence: [],
          updatedAt: '2026-10-06T00:00:00Z',
        },
      },
      input,
      undefined,
    ),
  );
  jest.mocked(useCreateCase).mockReturnValue(mutationTestResult(create));
  renderWithMantine(
    <AddFindingToCase
      alertId="alert-1"
      name="Admin failures"
      from={1000}
      to={2000}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Investigate finding' }));
  await screen.findByLabelText('New case name');
  fireEvent.click(
    screen.getByRole('button', { name: 'Create case and add finding' }),
  );
  expect(attach).toHaveBeenCalledWith(
    { caseId: 'case-1', alertId: 'alert-1', from: 1000, to: 2000 },
    expect.anything(),
  );
});

it('hides the finding mutation action from readers', () => {
  renderWithMantine(
    <AddFindingToCase
      alertId="alert-1"
      name="Admin failures"
      from={1000}
      to={2000}
      canEdit={false}
    />,
  );
  expect(
    screen.queryByRole('button', { name: 'Investigate finding' }),
  ).not.toBeInTheDocument();
});

it('withholds current-rule attachment in the historical-only installation', () => {
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: true,
    hotEvidence: false,
    full: false,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  renderWithMantine(
    <AddFindingToCase alertId="a" name="Current rule" from={1000} to={2000} />,
  );
  expect(
    screen.queryByRole('button', { name: 'Investigate finding' }),
  ).not.toBeInTheDocument();
});

it('does not open any finding picker when cases are unavailable', () => {
  jest.mocked(useCaseCapabilities).mockReturnValue({
    available: false,
    hotEvidence: false,
    full: false,
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  renderWithMantine(
    <AddFindingToCase
      alertId="a"
      alertHistoryId="h"
      name="Historical finding"
    />,
  );
  expect(
    screen.queryByRole('button', { name: 'Investigate finding' }),
  ).not.toBeInTheDocument();
});
