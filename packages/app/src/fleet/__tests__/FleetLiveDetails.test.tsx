import type { ReactNode } from 'react';
import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import FleetPage from '@/fleet/FleetPage';
import type { FleetAgent, FleetSummary } from '@/fleet/types';

const mockReady = {
  isLoading: false,
  isFetching: false,
  isError: false,
  isSuccess: true,
  refetch: jest.fn(),
};
let mockRows: FleetAgent[] = [];
let mockSummary: FleetSummary | undefined;
let mockSummaryError = false;
let mockInventoryError = false;
jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useFleetAgents: () => ({
      ...mockReady,
      isError: mockInventoryError,
      error: mockInventoryError ? new Error('Inventory refresh failed') : null,
      data: { data: mockRows, page: { nextCursor: null } },
    }),
    useFleetSummary: () => ({
      ...mockReady,
      data: mockSummary,
      isError: mockSummaryError,
    }),
    useFleetConfig: () => ({ ...mockReady, data: undefined }),
    useFleetHistory: () => ({ ...mockReady, data: { data: [] } }),
    useFleetRolloutStatus: () => ({ ...mockReady, data: null }),
    useEnrollmentTokens: () => ({ ...mockReady, data: { data: [] } }),
    useUpdateFleetConfig: () => ({ mutateAsync: jest.fn() }),
    usePreviewFleetRollout: () => ({ mutateAsync: jest.fn() }),
    useStartFleetRollout: () => ({ mutateAsync: jest.fn() }),
    useRollbackFleet: () => ({ mutateAsync: jest.fn() }),
    useRevokeEnrollmentToken: () => ({ mutateAsync: jest.fn() }),
  },
}));
jest.mock('@/layout', () => ({ withAppNav: (page: ReactNode) => page }));
jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ content }: { content: ReactNode }) => <>{content}</>,
}));
jest.mock('@/theme/ThemeProvider', () => ({
  useBrandDisplayName: () => 'ClickSec',
}));

it('keeps an open agent drawer on the latest server evidence', async () => {
  mockRows = [
    {
      instanceUid: '12'.repeat(16),
      role: 'edge',
      labels: {},
      lastSeen: new Date().toISOString(),
      freshness: 'fresh',
      desiredConfigVersion: 2,
      configVersion: 1,
      sequenceNum: 1,
      drift: 'converging',
      rollout: 'pending',
      hasComponentInventory: true,
      healthProof: 'unbound',
    },
  ];
  const user = userEvent.setup();
  const view = render(<FleetPage />, {
    wrapper: ({ children }) => <MantineProvider>{children}</MantineProvider>,
  });
  await user.click(
    screen.getByRole('button', {
      name: `View details for ${mockRows[0].instanceUid}`,
    }),
  );
  const dialog = await screen.findByRole('dialog');
  expect(
    within(dialog).getByText('Not bound to offered config'),
  ).toBeInTheDocument();
  mockRows = [
    {
      ...mockRows[0],
      configVersion: 2,
      drift: 'in-sync',
      rollout: 'applied',
      healthProof: 'current',
    },
  ];
  view.rerender(<FleetPage />);
  expect(
    within(screen.getByRole('dialog')).getByText('Verified for offered config'),
  ).toBeInTheDocument();
  expect(
    within(screen.getByRole('dialog')).queryByText(
      'Not bound to offered config',
    ),
  ).not.toBeInTheDocument();
});

it('withdraws a cached healthy total when its refresh fails', () => {
  mockSummary = {
    status: 'healthy',
    asOf: new Date().toISOString(),
    totalAgents: 1,
    drift: { 'in-sync': 1, converging: 0, drifted: 0, unknown: 0 },
    freshness: { fresh: 1, stale: 0 },
    rollout: {
      pending: 0,
      offered: 0,
      applying: 0,
      applied: 1,
      failed: 0,
      stale: 0,
    },
    remoteConfigStatuses: {
      UNSET: 0,
      APPLIED: 1,
      APPLYING: 0,
      FAILED: 0,
      unknown: 0,
    },
    configVersions: { '1': 1 },
    agentVersions: { unknown: 1 },
    topology: { status: 'configured', roles: { edge: 1, gateway: 0 } },
    continuousBacklogAge: {
      basis: 'sampled-continuously-positive-queue-run',
      status: 'unknown',
      ageSeconds: null,
      lowerBound: false,
      observedAt: null,
      window: {
        start: new Date().toISOString(),
        end: new Date().toISOString(),
        sampleIntervalSeconds: 15,
      },
      precisionSeconds: 15,
      reason: 'missing-series',
    },
    deliveryTelemetry: { status: 'not-observed', unknown: true },
  };
  mockSummaryError = false;
  const view = render(<FleetPage />, {
    wrapper: ({ children }) => <MantineProvider>{children}</MantineProvider>,
  });
  expect(screen.getByText('1 of 1')).toBeInTheDocument();
  mockSummaryError = true;
  view.rerender(<FleetPage />);
  expect(screen.queryByText('1 of 1')).not.toBeInTheDocument();
  expect(screen.getByText('Healthy agents')).toBeInTheDocument();
});

it('withdraws cached health from rows and the open drawer when inventory refresh fails', async () => {
  mockInventoryError = false;
  mockRows = [
    {
      instanceUid: '34'.repeat(16),
      role: 'edge',
      labels: {},
      lastSeen: new Date().toISOString(),
      freshness: 'fresh',
      sequenceNum: 1,
      drift: 'in-sync',
      rollout: 'applied',
      hasComponentInventory: true,
      healthProof: 'current',
    },
  ];
  const user = userEvent.setup();
  const view = render(<FleetPage />, {
    wrapper: ({ children }) => <MantineProvider>{children}</MantineProvider>,
  });
  await user.click(
    screen.getByRole('button', {
      name: `View details for ${mockRows[0].instanceUid}`,
    }),
  );
  const dialog = await screen.findByRole('dialog');
  expect(
    within(dialog).getByText('Verified for offered config'),
  ).toBeInTheDocument();
  mockInventoryError = true;
  view.rerender(<FleetPage />);
  expect(
    screen.queryByText('Verified for offered config'),
  ).not.toBeInTheDocument();
  expect(
    within(dialog).getByText('Latest agent evidence unavailable'),
  ).toBeInTheDocument();
  mockInventoryError = false;
  view.rerender(<FleetPage />);
  expect(
    within(dialog).getByText('Verified for offered config'),
  ).toBeInTheDocument();
});
