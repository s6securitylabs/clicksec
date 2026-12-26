import { useRouter } from 'next/router';
import type { ReactNode } from 'react';
import {
  can,
  type UserRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';

import api from '@/api';
import TeamPage from '@/TeamPage';
import { usePermissions } from '@/usePermissions';

jest.mock('next/router', () => ({ useRouter: jest.fn() }));
jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useTeam: jest.fn(), useSetTeamName: jest.fn() },
}));
jest.mock('@/components/PageHeader', () => ({
  PageHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
// What the tabs hold does not matter here, only which one is open.
function mockSection() {
  return { __esModule: true, default: () => null };
}
jest.mock('@/components/LinuxAgentOnboarding/LinuxAgentSection', () =>
  mockSection(),
);
jest.mock('@/components/TeamSettings/AccountSection', () => mockSection());
jest.mock('@/components/TeamSettings/ApiKeysSection', () => mockSection());
jest.mock('@/components/TeamSettings/ConnectionsSection', () => mockSection());
jest.mock('@/components/TeamSettings/IacMigrationSection', () => mockSection());
jest.mock('@/components/TeamSettings/IntegrationsSection', () => mockSection());
jest.mock('@/components/TeamSettings/McpServerSection', () => mockSection());
jest.mock('@/components/TeamSettings/SecurityPoliciesSection', () =>
  mockSection(),
);
jest.mock('@/components/TeamSettings/SourcesSection', () => mockSection());
jest.mock('@/components/TeamSettings/TeamMembersSection', () => mockSection());
jest.mock('@/components/TeamSettings/TeamQueryConfigSection', () =>
  mockSection(),
);
jest.mock('@/governance/AuditPanel', () => mockSection());
jest.mock('@/governance/StoragePanel', () => mockSection());
jest.mock('@/governance/UsagePanel', () => mockSection());

let query: Record<string, string>;
const replace = jest.fn((url: { query: Record<string, string> }) => {
  query = url.query;
  return Promise.resolve(true);
});

function roleIs(role: UserRole | 'loading') {
  jest
    .mocked(usePermissions)
    .mockReturnValue(
      role === 'loading'
        ? { role: 'viewer', isLoading: true, can: () => false }
        : { role, isLoading: false, can: wanted => can(role, wanted) },
    );
}

/** Opens the page as after a full load: the role arrives after the team. */
function openPage(link: Record<string, string>, role: UserRole) {
  query = link;
  roleIs('loading');
  const page = () => (
    <MantineProvider>
      <TeamPage />
    </MantineProvider>
  );
  // Each step twice, so that a changed address is read as well.
  const view = render(page());
  view.rerender(page());
  roleIs(role);
  view.rerender(page());
  view.rerender(page());
}

const openTab = () => screen.getByRole('tab', { selected: true }).textContent;

beforeEach(() => {
  replace.mockClear();
  window.location.hash = '';
  jest.mocked(useRouter).mockImplementation(
    () =>
      ({
        isReady: true,
        pathname: '/team',
        query,
        replace,
      }) as unknown as ReturnType<typeof useRouter>,
  );
  jest.mocked(api.useTeam).mockReturnValue({
    data: { _id: 'team', name: 'My team', allowedAuthMethods: [] },
    isLoading: false,
    refetch: jest.fn(),
  } as unknown as ReturnType<typeof api.useTeam>);
  jest
    .mocked(api.useSetTeamName)
    .mockReturnValue({} as ReturnType<typeof api.useSetTeamName>);
});

it.each([
  ['data', 'Data'],
  ['team', 'Members'],
  ['account', 'My account'],
  ['api-agents', 'API & Agents'],
  ['integrations', 'Integrations'],
  ['advanced', 'Query Settings'],
  ['storage', 'Storage'],
  ['usage', 'Usage'],
  ['audit', 'Audit'],
])('opens the tab that a link names: %s', (tab, label) => {
  openPage({ tab }, 'owner');
  expect(openTab()).toBe(label);
  expect(replace).not.toHaveBeenCalled();
});

it('opens Data for a link to one source, and keeps the source in the address', () => {
  window.location.hash = '#source-1';
  openPage({}, 'owner');
  expect(openTab()).toBe('Data');
  expect(replace).toHaveBeenCalledTimes(1);
  expect(replace.mock.calls[0][0]).toMatchObject({
    query: { tab: 'data' },
    hash: 'source-1',
  });
});

it('opens Members for someone who may not see the tab', () => {
  openPage({ tab: 'integrations' }, 'viewer');
  expect(openTab()).toBe('Members');
  expect(query).toEqual({ tab: 'team' });
});
