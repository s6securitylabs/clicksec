import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import ArchiveExpiryPanel from '@/governance/ArchiveExpiryPanel';
import HotRetentionPanel from '@/governance/HotRetentionPanel';
import { useStoragePolicy } from '@/governance/storageApi';
import StoragePanel from '@/governance/StoragePanel';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

const release = jest.fn().mockResolvedValue({});
jest.mock('@/governance/storageApi', () => ({
  useStoragePolicy: jest.fn(),
  useStoragePolicyMutations: () => ({
    update: { mutateAsync: jest.fn(), isPending: false },
    hold: { mutateAsync: jest.fn(), isPending: false },
    release: { mutateAsync: release, isPending: false, reset: jest.fn() },
  }),
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/governance/HotRetentionPanel', () => ({
  __esModule: true,
  default: jest.fn(() => <div>Hot retention jobs</div>),
}));
jest.mock('@/governance/ArchiveExpiryPanel', () => ({
  __esModule: true,
  default: jest.fn(() => <div>Archive expiry</div>),
}));
const policy = {
  version: 2,
  hotRetentionDays: 30,
  archiveRetentionDays: 365,
  holds: [
    {
      id: 'owned-hold',
      reason: 'Preserve incident evidence',
      createdBy: 'owned-user',
      createdAt: '2026-10-06T12:00:00Z',
    },
  ],
};
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', isLoading: false, can: () => true });
  jest.mocked(useStoragePolicy).mockReturnValue(queryTestResult(policy));
});
const show = () =>
  render(
    <MantineProvider>
      <StoragePanel active />
    </MantineProvider>,
  );
it('shows the reviewed retention and held original with explicit release controls', () => {
  show();
  expect(screen.getByLabelText('Hot retention days')).toHaveValue('30');
  expect(screen.getByLabelText('Archive retention days')).toHaveValue('365');
  expect(screen.getByText('Preserve incident evidence')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Release hold' })).toBeEnabled();
  expect(screen.getByText('Hot retention jobs')).toBeInTheDocument();
  expect(jest.mocked(HotRetentionPanel).mock.calls[0][0]).toEqual({
    active: true,
    policy,
  });
  expect(screen.getByText('Archive expiry')).toBeInTheDocument();
  expect(jest.mocked(ArchiveExpiryPanel).mock.calls[0][0]).toEqual({
    active: true,
    policy,
  });
});
it('hides previously cached hold details after permission loss', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', isLoading: false, can: () => false });
  show();
  expect(
    screen.queryByText('Preserve incident evidence'),
  ).not.toBeInTheDocument();
  expect(useStoragePolicy).toHaveBeenCalledWith(false);
});
it('shows retry on a read failure without claiming storage has no holds', () => {
  jest
    .mocked(useStoragePolicy)
    .mockReturnValue(
      queryTestResult<NonNullable<ReturnType<typeof useStoragePolicy>['data']>>(
        undefined,
        new Error('Unavailable'),
      ),
    );
  show();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load storage policy',
  );
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  expect(screen.queryByText('No legal holds')).not.toBeInTheDocument();
});

it('requires an explicit reason and the reviewed policy version to release the owned hold', async () => {
  show();
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Release hold' }));
  expect(
    await screen.findByRole('button', { name: 'Confirm release' }),
  ).toBeDisabled();
  await user.type(screen.getByLabelText('Hold release reason'), 'Concluded');
  await user.click(screen.getByRole('button', { name: 'Confirm release' }));
  expect(release).toHaveBeenCalledWith({
    holdId: 'owned-hold',
    expectedVersion: 2,
    reason: 'Concluded',
  });
});
