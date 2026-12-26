import { MantineProvider } from '@mantine/core';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  type ArchiveExpiryIntent,
  type ArchiveExpiryReconciliation,
  useArchiveExpiryAccess,
  useArchiveExpiryCandidates,
  useArchiveExpiryCommands,
  useArchiveExpiryJobs,
} from '@/governance/archiveExpiryApi';
import type { ArchiveExpiryJob } from '@/governance/archiveExpiryContract';
import ArchiveExpiryPanel from '@/governance/ArchiveExpiryPanel';
import type { StoragePolicy } from '@/governance/storageApi';
import {
  archiveExpiryCandidateFixture,
  archiveExpiryJobFixture,
} from '@/testUtils/archiveExpiryFixtures';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/governance/archiveExpiryApi', () => ({
  useArchiveExpiryAccess: jest.fn(),
  useArchiveExpiryCandidates: jest.fn(),
  useArchiveExpiryCommands: jest.fn(),
  useArchiveExpiryJobs: jest.fn(),
}));
const run = jest.fn<Promise<ArchiveExpiryJob>, [ArchiveExpiryIntent]>();
const reconcile = jest.fn<
  Promise<ArchiveExpiryJob>,
  [ArchiveExpiryReconciliation]
>();
const policy: StoragePolicy = {
  version: 7,
  hotRetentionDays: 30,
  archiveRetentionDays: 36500,
  holds: [],
};
const access = {
  allowed: true,
  key: ['governance', 'archive-expiry', 'owned-team', 'owned-user', 'owner'],
  denied: false,
};
beforeEach(() => {
  jest.clearAllMocks();
  run.mockResolvedValue(archiveExpiryJobFixture());
  reconcile.mockResolvedValue(archiveExpiryJobFixture());
  jest.mocked(useArchiveExpiryAccess).mockReturnValue(access);
  jest
    .mocked(useArchiveExpiryJobs)
    .mockReturnValue(queryTestResult({ jobs: [] }));
  jest
    .mocked(useArchiveExpiryCandidates)
    .mockReturnValue(
      queryTestResult({ archives: [archiveExpiryCandidateFixture()] }),
    );
  jest.mocked(useArchiveExpiryCommands).mockReturnValue({
    run: {
      ...mutationTestResult<ArchiveExpiryJob, ArchiveExpiryIntent>(jest.fn()),
      mutateAsync: run,
    },
    reconcile: {
      ...mutationTestResult<ArchiveExpiryJob, ArchiveExpiryReconciliation>(
        jest.fn(),
      ),
      mutateAsync: reconcile,
    },
  });
});
const panel = (current = policy) => (
  <MantineProvider>
    <ArchiveExpiryPanel active policy={current} />
  </MantineProvider>
);

it('selects an owned archive and requires a reason with the reviewed policy version, without claiming export time proves age', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  expect(screen.getByText(/storage age is checked/i)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Expire archive' }));
  expect(
    await screen.findByRole('button', { name: 'Confirm archive expiry' }),
  ).toBeDisabled();
  expect(screen.getByRole('dialog')).toHaveTextContent('36500 days');
  view.rerender(panel({ ...policy, version: 8 }));
  await user.type(
    screen.getByLabelText('Archive action reason'),
    '  Scheduled expiry  ',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm archive expiry' }),
  );
  await waitFor(() =>
    expect(run).toHaveBeenCalledWith({
      pipelineId: policyId(),
      manifestId: archiveExpiryJobFixture().manifestId,
      expectedVersion: 7,
      reason: 'Scheduled expiry',
    }),
  );
});
const policyId = () => archiveExpiryCandidateFixture().pipelineId;

it('blocks an open confirmation if a legal hold appears', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Expire archive' }));
  await user.type(
    await screen.findByLabelText('Archive action reason'),
    'Reviewed expiry',
  );
  view.rerender(
    panel({
      ...policy,
      holds: [
        {
          id: 'hold',
          reason: 'Preserve',
          createdBy: 'owner',
          createdAt: '2026-10-06T12:00:00Z',
        },
      ],
    }),
  );
  expect(
    screen.getByRole('button', { name: 'Confirm archive expiry' }),
  ).toBeDisabled();
  expect(run).not.toHaveBeenCalled();
});

it('shows uncertain original-version receipts and requires a reasoned versioned reconciliation', async () => {
  const job = archiveExpiryJobFixture({
    status: 'reconciliation-required',
    steps: [{ index: 0, state: 'submitted' }],
  });
  jest
    .mocked(useArchiveExpiryJobs)
    .mockReturnValue(queryTestResult({ jobs: [job] }));
  render(panel());
  expect(screen.getByRole('button', { name: 'Expire archive' })).toBeDisabled();
  expect(screen.getByText('Submitted')).toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(
    screen.getByRole('button', { name: 'Reconcile archive job' }),
  );
  await user.type(
    await screen.findByLabelText('Archive action reason'),
    'Check original receipts',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm reconciliation' }),
  );
  await waitFor(() =>
    expect(reconcile).toHaveBeenCalledWith({
      jobId: job.jobId,
      expectedVersion: job.version,
      reason: 'Check original receipts',
    }),
  );
});

it('distinguishes a failed archive listing from an empty listing and offers refresh', () => {
  jest.mocked(useArchiveExpiryCandidates).mockReturnValue(
    queryTestResult<{
      archives: ReturnType<typeof archiveExpiryCandidateFixture>[];
    }>(undefined, new Error('Unavailable')),
  );
  render(panel());
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load archive expiry',
  );
  expect(screen.queryByText('No retained archives')).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Expire archive' }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Refresh archives and jobs' }),
  ).toBeEnabled();
});

it('hides retained archive identifiers and consent when the server denies access despite cached role data', async () => {
  const view = render(panel());
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'Expire archive' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  jest
    .mocked(useArchiveExpiryAccess)
    .mockReturnValue({ ...access, allowed: false, denied: true });
  view.rerender(panel());
  expect(
    screen.queryByText(archiveExpiryJobFixture().manifestId),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByText(/access changed/i)).toBeInTheDocument();
  expect(run).not.toHaveBeenCalled();
});

it('reports a young original as retained and requires refreshed receipts before another action', async () => {
  run.mockRejectedValueOnce({
    response: {
      status: 409,
      json: async () => ({
        message: 'Original archive is not due for expiry',
      }),
    },
  });
  render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Expire archive' }));
  await user.type(
    await screen.findByLabelText('Archive action reason'),
    'Reviewed expiry',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm archive expiry' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(/retention age/i);
  expect(screen.getByRole('button', { name: 'Expire archive' })).toBeDisabled();
  expect(run).toHaveBeenCalledTimes(1);
});
