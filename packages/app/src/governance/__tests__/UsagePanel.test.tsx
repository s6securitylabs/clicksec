import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { type UsageSnapshot, useUsage } from '@/governance/usageApi';
import UsagePanel from '@/governance/UsagePanel';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@testing-library/jest-dom';

jest.mock('@/governance/usageApi', () => ({
  ...jest.requireActual<typeof import('@/governance/usageApi')>(
    '@/governance/usageApi',
  ),
  useUsage: jest.fn(),
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
const snapshot: UsageSnapshot = {
  version: 'clicksec.usage.v1',
  observedAt: '2026-10-06T12:00:00.000Z',
  hot: {
    status: 'available',
    observedAt: '2026-10-06T12:00:00.000Z',
    rows: '1',
    compressedBytes: '9007199254740993',
    uncompressedBytes: '9007199254740993',
    tables: [],
  },
  archive: { status: 'unavailable', reason: 'unavailable' },
  delivery: {
    status: 'available',
    observedAt: '2026-10-06T12:00:00.000Z',
    window: {
      start: '2026-10-06T11:55:00.000Z',
      end: '2026-10-06T12:00:00.000Z',
    },
    destinations: [
      {
        pipelineId: 'owned-pipeline',
        pipelineName: 'Private delivery pipeline',
        destinationId: 'owned-destination',
        destinationKind: 'otlp',
        signal: 'logs',
        volume: { status: 'unavailable', reason: 'missing-or-invalid-counter' },
        estimate: null,
      },
    ],
  },
  prices: {},
  estimates: {
    currency: null,
    hot: null,
    archive: null,
    complete: false,
    assumptions: ['Only observed active bytes are priced.'],
  },
};
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'owner', isLoading: false, can: () => true });
  jest.mocked(useUsage).mockReturnValue(queryTestResult(snapshot));
});
afterEach(() => {
  jest.useRealTimers();
});
function show() {
  return render(
    <MantineProvider>
      <UsagePanel active />
    </MantineProvider>,
  );
}
it('renders exact large counts and keeps missing costs and volumes unknown', () => {
  show();
  expect(screen.getByText(/9,007,199,254,740,993/)).toBeInTheDocument();
  expect(screen.getByText('Private delivery pipeline')).toBeInTheDocument();
  expect(
    screen.getByText('Only observed active bytes are priced.'),
  ).toBeInTheDocument();
  expect(screen.getAllByText('Unknown').length).toBeGreaterThan(1);
  expect(screen.queryByText('0.000000')).not.toBeInTheDocument();
});
it('hides previously cached usage after permission loss', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', isLoading: false, can: () => false });
  show();
  expect(
    screen.queryByText('Private delivery pipeline'),
  ).not.toBeInTheDocument();
  expect(useUsage).toHaveBeenCalledWith(false, {});
});
it('requires a currency for explicit prices and provides an accessible refresh', () => {
  show();
  expect(screen.getByLabelText('Currency')).toHaveValue('');
  expect(screen.getByLabelText('Hot price per GiB per month')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Refresh usage' })).toBeEnabled();
});
it('applies prices only after a valid explicit currency is provided', async () => {
  show();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Hot price per GiB per month'), '1.25');
  expect(
    screen.getByRole('button', { name: 'Update estimate' }),
  ).toBeDisabled();
  await user.type(screen.getByLabelText('Currency'), 'usd');
  await user.click(screen.getByRole('button', { name: 'Update estimate' }));
  expect(useUsage).toHaveBeenLastCalledWith(true, {
    currency: 'USD',
    hotGiBMonth: '1.25',
  });
});
it('shows a retryable read error while hiding stale measured counts', () => {
  jest
    .mocked(useUsage)
    .mockReturnValue(
      queryTestResult<UsageSnapshot>(undefined, new Error('Unavailable')),
    );
  show();
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load usage');
  expect(
    screen.queryByText('Private delivery pipeline'),
  ).not.toBeInTheDocument();
});
