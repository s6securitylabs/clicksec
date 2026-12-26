import { MantineProvider } from '@mantine/core';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import HotRetentionPanel from '@/governance/HotRetentionPanel';
import {
  RetentionIntent,
  RetentionJob,
  RetentionReconciliation,
  useRetentionAccess,
  useRetentionCommands,
  useRetentionJobs,
} from '@/governance/retentionApi';
import { StoragePolicy } from '@/governance/storageApi';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';
import { retentionJobFixture } from '@/testUtils/retentionFixtures';

jest.mock('@/governance/retentionApi', () => ({
  ...jest.requireActual<typeof import('@/governance/retentionApi')>(
    '@/governance/retentionApi',
  ),
  useRetentionAccess: jest.fn(),
  useRetentionJobs: jest.fn(),
  useRetentionCommands: jest.fn(),
}));
const run = jest.fn<Promise<RetentionJob>, [RetentionIntent]>();
const reconcile = jest.fn<Promise<RetentionJob>, [RetentionReconciliation]>();
const policy: StoragePolicy = {
  version: 7,
  hotRetentionDays: 30,
  archiveRetentionDays: 365,
  holds: [],
};
const access = {
  allowed: true,
  key: ['governance', 'retention-jobs', 'owned-team', 'owned-user', 'owner'],
};
beforeEach(() => {
  jest.clearAllMocks();
  run.mockResolvedValue(retentionJobFixture());
  reconcile.mockResolvedValue(retentionJobFixture());
  jest.mocked(useRetentionAccess).mockReturnValue(access);
  jest.mocked(useRetentionJobs).mockReturnValue(queryTestResult({ jobs: [] }));
  jest.mocked(useRetentionCommands).mockReturnValue({
    run: {
      ...mutationTestResult<RetentionJob, RetentionIntent>(jest.fn()),
      mutateAsync: run,
    },
    reconcile: {
      ...mutationTestResult<RetentionJob, RetentionReconciliation>(jest.fn()),
      mutateAsync: reconcile,
    },
    cancel: mutationTestResult<RetentionJob, RetentionReconciliation>(
      jest.fn(),
    ),
  });
});
const panel = (currentPolicy = policy) => (
  <MantineProvider>
    <HotRetentionPanel active policy={currentPolicy} />
  </MantineProvider>
);
it('requires a reason and confirms the reviewed policy version before removing hot data', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Run hot retention' }));
  expect(
    await screen.findByRole('button', { name: 'Confirm hot retention' }),
  ).toBeDisabled();
  expect(screen.getByRole('dialog')).toHaveTextContent(
    'Archived originals remain retained',
  );
  view.rerender(panel({ ...policy, version: 8 }));
  await user.type(
    screen.getByLabelText('Retention action reason'),
    '  Scheduled retention  ',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm hot retention' }),
  );
  await waitFor(() =>
    expect(run).toHaveBeenCalledWith({
      expectedVersion: 7,
      reason: 'Scheduled retention',
    }),
  );
  expect(run).toHaveBeenCalledTimes(1);
});

it.each<StoragePolicy>([
  {
    ...policy,
    holds: [
      {
        id: 'hold',
        reason: 'Preserve evidence',
        createdBy: 'owner',
        createdAt: '2026-10-06T12:00:00Z',
      },
    ],
  },
  {
    ...policy,
    mutation: {
      id: 'mutation',
      action: 'delete',
      signal: 'logs',
      actorId: 'owner',
      startedAt: '2026-10-06T12:00:00Z',
    },
  },
])(
  'blocks a destructive run while storage protection or a policy receipt is active',
  protectedPolicy => {
    render(panel(protectedPolicy));
    expect(
      screen.getByRole('button', { name: 'Run hot retention' }),
    ).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/hold|operation/i);
  },
);

it('keeps an uncertain job visible with all eight receipt steps and reasoned reconciliation', async () => {
  const job = retentionJobFixture({ status: 'reconciliation-required' });
  jest
    .mocked(useRetentionJobs)
    .mockReturnValue(queryTestResult({ jobs: [job] }));
  render(panel());
  expect(
    screen.getByRole('button', { name: 'Run hot retention' }),
  ).toBeDisabled();
  expect(screen.getByText('9007199254740993')).toBeInTheDocument();
  expect(screen.getAllByText('Planned')).toHaveLength(8);
  expect(screen.getByText(/acknowledgement is uncertain/i)).toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Reconcile job' }));
  expect(
    await screen.findByRole('button', { name: 'Confirm reconciliation' }),
  ).toBeDisabled();
  await user.type(
    screen.getByLabelText('Retention action reason'),
    'Check observed receipts',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm reconciliation' }),
  );
  await waitFor(() =>
    expect(reconcile).toHaveBeenCalledWith({
      jobId: job.jobId,
      expectedVersion: job.version,
      reason: 'Check observed receipts',
    }),
  );
  expect(run).not.toHaveBeenCalled();
});

it('offers refresh on a read failure without claiming there are no jobs', () => {
  jest
    .mocked(useRetentionJobs)
    .mockReturnValue(
      queryTestResult<{ jobs: RetentionJob[] }>(
        undefined,
        new Error('Unavailable'),
      ),
    );
  render(panel());
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not load retention jobs',
  );
  expect(screen.queryByText('No hot retention jobs')).not.toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Run hot retention' }),
  ).toBeDisabled();
});

it.each([403, 409, 503])(
  'requires refreshing an uncertain or rejected action before another request (%s)',
  async status => {
    run.mockRejectedValueOnce({ response: { status } });
    render(panel());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Run hot retention' }));
    await user.type(
      await screen.findByLabelText('Retention action reason'),
      'Scheduled retention',
    );
    await user.click(
      screen.getByRole('button', { name: 'Confirm hot retention' }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      status === 403 ? 'access' : status === 409 ? 'version' : 'verify',
    );
    expect(
      screen.getByRole('button', { name: 'Run hot retention' }),
    ).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Refresh jobs' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Run hot retention' }),
      ).toBeEnabled(),
    );
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it('shows an explicit empty state only after a successful read', () => {
  render(panel());
  expect(screen.getByText('No hot retention jobs')).toBeInTheDocument();
});

it('hides cached job details and consent after a role or account scope change', async () => {
  const job = retentionJobFixture({ status: 'reconciliation-required' });
  jest
    .mocked(useRetentionJobs)
    .mockReturnValue(queryTestResult({ jobs: [job] }));
  const view = render(panel());
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'Reconcile job' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  jest
    .mocked(useRetentionAccess)
    .mockReturnValue({ ...access, allowed: false });
  view.rerender(panel());
  expect(screen.queryByText('9007199254740993')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(useRetentionJobs).toHaveBeenLastCalledWith(false);
  jest.mocked(useRetentionAccess).mockReturnValue(access);
  view.rerender(panel());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  jest
    .mocked(useRetentionAccess)
    .mockReturnValue({ allowed: true, key: [...access.key, 'other-team'] });
  jest.mocked(useRetentionJobs).mockReturnValue(queryTestResult({ jobs: [] }));
  view.rerender(panel());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(run).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
});

it('blocks an open destructive confirmation when a new legal hold appears', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Run hot retention' }));
  await user.type(
    await screen.findByLabelText('Retention action reason'),
    'Scheduled retention',
  );
  view.rerender(
    panel({
      ...policy,
      holds: [
        {
          id: 'hold',
          reason: 'Preserve evidence',
          createdBy: 'owner',
          createdAt: '2026-10-06T12:00:00Z',
        },
      ],
    }),
  );
  expect(
    screen.getByRole('button', { name: 'Confirm hot retention' }),
  ).toBeDisabled();
  expect(run).not.toHaveBeenCalled();
});
