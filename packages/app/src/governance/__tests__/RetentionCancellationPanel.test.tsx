import { MantineProvider } from '@mantine/core';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import HotRetentionPanel from '@/governance/HotRetentionPanel';
import {
  type RetentionIntent,
  type RetentionJob,
  type RetentionReconciliation,
  useRetentionAccess,
  useRetentionCommands,
  useRetentionJobs,
} from '@/governance/retentionApi';
import type { StoragePolicy } from '@/governance/storageApi';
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
const cancel = jest.fn<Promise<RetentionJob>, [RetentionReconciliation]>();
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
  jest.resetAllMocks();
  cancel.mockResolvedValue(retentionJobFixture());
  jest.mocked(useRetentionAccess).mockReturnValue(access);
  jest.mocked(useRetentionJobs).mockReturnValue(
    queryTestResult({
      jobs: [retentionJobFixture({ status: 'reconciliation-required' })],
    }),
  );
  const commands = {
    run: {
      ...mutationTestResult<RetentionJob, RetentionIntent>(jest.fn()),
      mutateAsync: run,
    },
    reconcile: {
      ...mutationTestResult<RetentionJob, RetentionReconciliation>(jest.fn()),
      mutateAsync: reconcile,
    },
    cancel: {
      ...mutationTestResult<RetentionJob, RetentionReconciliation>(jest.fn()),
      mutateAsync: cancel,
    },
  };
  jest.mocked(useRetentionCommands).mockReturnValue(commands);
});
const panel = () => (
  <MantineProvider>
    <HotRetentionPanel active policy={policy} />
  </MantineProvider>
);

it('requires separate cancellation consent and keeps the reviewed job version', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Cancel job' }));
  expect(
    await screen.findByRole('button', { name: 'Confirm cancellation' }),
  ).toBeDisabled();
  expect(screen.getByRole('dialog')).toHaveTextContent(/already removed/i);
  expect(screen.getByRole('dialog')).toHaveTextContent(/original.*drain/i);
  jest.mocked(useRetentionJobs).mockReturnValue(
    queryTestResult({
      jobs: [
        retentionJobFixture({ status: 'reconciliation-required', version: 4 }),
      ],
    }),
  );
  view.rerender(panel());
  await user.type(
    screen.getByLabelText('Retention action reason'),
    '  Stop after checked receipts drain  ',
  );
  await user.click(
    screen.getByRole('button', { name: 'Confirm cancellation' }),
  );
  await waitFor(() =>
    expect(cancel).toHaveBeenCalledWith({
      jobId: retentionJobFixture().jobId,
      expectedVersion: 3,
      reason: 'Stop after checked receipts drain',
    }),
  );
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
});

it('displays cancelled partial receipts without claiming full expiry or blocking a new reviewed run', () => {
  const job = retentionJobFixture({
    status: 'cancelled',
    completedAt: '2026-10-06T12:05:00.000Z',
  });
  job.steps[0].state = 'complete';
  jest
    .mocked(useRetentionJobs)
    .mockReturnValue(queryTestResult({ jobs: [job] }));
  render(panel());
  expect(screen.getByText('Cancelled')).toBeInTheDocument();
  expect(screen.getByText(/1 of 8 tables complete/)).toBeInTheDocument();
  expect(
    screen.getByText(/already removed stays removed/i),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Cancel job' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Reconcile job' }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Run hot retention' }),
  ).toBeEnabled();
});

it.each(['queued', 'running', 'complete'] as const)(
  'does not offer cancellation for a %s job',
  status => {
    jest
      .mocked(useRetentionJobs)
      .mockReturnValue(
        queryTestResult({ jobs: [retentionJobFixture({ status })] }),
      );
    render(panel());
    expect(
      screen.queryByRole('button', { name: 'Cancel job' }),
    ).not.toBeInTheDocument();
  },
);

it.each([403, 409, 503])(
  'requires explicit refresh after cancellation is refused or cannot be observed (%s)',
  async status => {
    cancel.mockRejectedValueOnce({ response: { status } });
    render(panel());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Cancel job' }));
    await user.type(
      await screen.findByLabelText('Retention action reason'),
      'Stop after the original drains',
    );
    await user.click(
      screen.getByRole('button', { name: 'Confirm cancellation' }),
    );
    const failure = await screen.findByText('Review retention outcome');
    expect(failure.closest('[role="alert"]')).toHaveTextContent(
      status === 403 ? 'access' : status === 409 ? 'drain' : 'verify',
    );
    expect(screen.getByRole('button', { name: 'Cancel job' })).toBeDisabled();
    expect(cancel).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Refresh jobs' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Cancel job' })).toBeEnabled(),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it('drops cancellation consent and private progress after permission revocation', async () => {
  const view = render(panel());
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'Cancel job' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  jest
    .mocked(useRetentionAccess)
    .mockReturnValue({ ...access, allowed: false });
  view.rerender(panel());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.queryByText('9007199254740993')).not.toBeInTheDocument();
  jest.mocked(useRetentionAccess).mockReturnValue(access);
  view.rerender(panel());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(cancel).not.toHaveBeenCalled();
});

it('blocks an open cancellation confirmation when the job stops requiring reconciliation', async () => {
  const view = render(panel());
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Cancel job' }));
  await user.type(
    await screen.findByLabelText('Retention action reason'),
    'Stop the remaining work',
  );
  jest
    .mocked(useRetentionJobs)
    .mockReturnValue(
      queryTestResult({ jobs: [retentionJobFixture({ status: 'complete' })] }),
    );
  view.rerender(panel());
  expect(
    screen.getByRole('button', { name: 'Confirm cancellation' }),
  ).toBeDisabled();
  expect(cancel).not.toHaveBeenCalled();
});
