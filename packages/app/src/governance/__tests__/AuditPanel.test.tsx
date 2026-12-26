import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { useAuditPage } from '@/governance/api';
import AuditPanel from '@/governance/AuditPanel';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

jest.mock('@/governance/api', () => ({ useAuditPage: jest.fn() }));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', isLoading: false, can: () => true });
  jest.mocked(useAuditPage).mockReturnValue(
    queryTestResult<NonNullable<ReturnType<typeof useAuditPage>['data']>>({
      data: [
        {
          id: 'audit1',
          createdAt: '2026-10-06T12:00:00Z',
          actorId: 'owned actor',
          correlationId: 'correlation-1',
          permission: 'pipeline:write',
          operation: 'http.patch',
          reason: 'reviewed update',
          role: 'owner',
          version: 'role:2',
          outcome: 'pending',
        },
      ],
      nextCursor: 'next-page',
    }),
  );
});
const show = () =>
  render(
    <MantineProvider>
      <AuditPanel active />
    </MantineProvider>,
  );

it('shows pending outcomes as unknown and pages through the returned cursor', async () => {
  show();
  expect(
    within(screen.getByRole('table')).getByText('Outcome unknown'),
  ).toBeInTheDocument();
  expect(screen.getByText('correlation-1')).toBeInTheDocument();
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'Next page' }));
  expect(useAuditPage).toHaveBeenLastCalledWith({
    enabled: true,
    cursor: 'next-page',
    outcome: undefined,
  });
});
it('hides cached audit records when role permission has been removed', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', isLoading: false, can: () => false });
  show();
  expect(screen.queryByText('owned actor')).not.toBeInTheDocument();
  expect(useAuditPage).toHaveBeenCalledWith({
    enabled: false,
    cursor: undefined,
    outcome: undefined,
  });
});
it('shows an actionable read failure without asserting an empty audit', () => {
  jest
    .mocked(useAuditPage)
    .mockReturnValue(
      queryTestResult<NonNullable<ReturnType<typeof useAuditPage>['data']>>(
        undefined,
        new Error('Read unavailable'),
      ),
    );
  show();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load the audit records',
  );
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
});
