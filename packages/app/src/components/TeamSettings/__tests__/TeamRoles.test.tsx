import type {
  MeApiResponse,
  TeamInvitationsApiResponse,
  TeamMembersApiResponse,
} from '@hyperdx/common-utils/dist/types';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import api from '@/api';
import TeamMemberRoleControl from '@/components/TeamSettings/TeamMemberRoleControl';
import TeamMembersSection from '@/components/TeamSettings/TeamMembersSection';
import { governanceIdentity } from '@/testUtils/governanceFixtures';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/theme/ThemeProvider', () => ({
  useBrandDisplayName: () => 'ClickSec',
}));
jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useMe: jest.fn(),
    useChangeTeamRole: jest.fn(),
    useTeamMembers: jest.fn(),
    useTeamInvitations: jest.fn(),
    useSaveTeamInvitation: jest.fn(),
    useDeleteTeamMember: jest.fn(),
    useDeleteTeamInvitation: jest.fn(),
  },
}));
const mutate = jest.fn();
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: jest.fn(),
  });
});
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult<MeApiResponse | null>(governanceIdentity('owner')),
    );
  jest
    .mocked(api.useChangeTeamRole)
    .mockReturnValue(
      mutationTestResult<
        NonNullable<ReturnType<typeof api.useChangeTeamRole>['data']>,
        Parameters<ReturnType<typeof api.useChangeTeamRole>['mutate']>[0]
      >(mutate),
    );
  jest
    .mocked(api.useSaveTeamInvitation)
    .mockReturnValue(
      mutationTestResult<
        { url: string },
        Parameters<ReturnType<typeof api.useSaveTeamInvitation>['mutate']>[0]
      >(mutate),
    );
  jest
    .mocked(api.useDeleteTeamMember)
    .mockReturnValue(
      mutationTestResult<{ message: string }, { userId: string }>(mutate),
    );
  jest
    .mocked(api.useDeleteTeamInvitation)
    .mockReturnValue(
      mutationTestResult<{ message: string }, { id: string }>(mutate),
    );
  jest
    .mocked(api.useTeamMembers)
    .mockReturnValue(queryTestResult<TeamMembersApiResponse>({ data: [] }));
  jest.mocked(api.useTeamInvitations).mockReturnValue(
    queryTestResult<TeamInvitationsApiResponse>({
      data: [
        {
          _id: 'fixture-invite',
          createdAt: '2026-10-06T12:00:00Z',
          email: 'cached@example.test',
          url: 'private-invitation',
        },
      ],
    }),
  );
});

it('lets an owner select and save a member role through the mutation hook', async () => {
  render(
    <MantineProvider>
      <TeamMemberRoleControl
        userId="member"
        role="viewer"
        onSaved={jest.fn()}
      />
    </MantineProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('combobox', { name: 'Team member role' }));
  await user.keyboard('{ArrowDown}{Enter}');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(mutate).toHaveBeenCalledWith(
    { userId: 'member', role: 'analyst' },
    expect.any(Object),
  );
});

it('keeps privileged member controls out of an administrator role', () => {
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult<MeApiResponse | null>(governanceIdentity('admin')),
    );
  render(
    <MantineProvider>
      <TeamMemberRoleControl userId="member" role="owner" onSaved={jest.fn()} />
    </MantineProvider>,
  );
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(screen.getByText('owner')).toBeInTheDocument();
});

it('disables invitations and hides cached invitation tokens after role access is removed', () => {
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult<MeApiResponse | null>(governanceIdentity('viewer')),
    );
  render(
    <MantineProvider>
      <TeamMembersSection />
    </MantineProvider>,
  );
  expect(
    screen.getByRole('button', { name: 'Invite Team Member' }),
  ).toBeDisabled();
  expect(screen.queryByText('cached@example.test')).not.toBeInTheDocument();
  expect(api.useTeamInvitations).toHaveBeenCalledWith({ enabled: false });
});
