import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { fireEvent, screen } from '@testing-library/react';

import DetectionPage from '@/DetectionPage';
import {
  type DetectionAction,
  type DetectionSummary,
  useDetection,
  useDetectionHealth,
  useDetectionMutation,
  useWindowCost,
} from '@/detections/api';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@/setupTests';

let mockDetectionId = 'rule1';
jest.mock('next/router', () => ({
  useRouter: () => ({
    query: { detectionId: mockDetectionId },
    push: jest.fn(),
  }),
}));
jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('@/components/PageHeader', () => ({ PageHeader: () => null }));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/detections/api', () => ({
  useDetection: jest.fn(),
  useDetectionHealth: jest.fn(),
  useDetectionMutation: jest.fn(),
  useWindowCost: jest.fn(),
}));
jest.mock('@/detections/DetectionHistory', () => ({
  DetectionHistory: () => <div>Finding history</div>,
}));
jest.mock('@/detections/DetectionOperations', () => ({
  DetectionOperations: () => null,
  DetectionVersions: () => null,
}));
jest.mock('@/detections/DetectionEditor', () => ({
  DetectionEditor: ({
    onPreviewReady,
  }: {
    onPreviewReady: (ready: boolean) => void;
  }) => <button onClick={() => onPreviewReady(true)}>Complete preview</button>,
}));
const saved: DetectionSummary = {
  _id: 'rule1',
  version: 3,
  enabled: false,
  state: 'OK',
  name: 'Denied',
  source: 'saved_search',
  savedSearchId: 'search1',
  interval: '1m',
  threshold: 0,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: null },
  query: { where: 'original', whereLanguage: 'sql', filters: [] },
};
beforeEach(() => {
  mockDetectionId = 'rule1';
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'analyst', can: () => true, isLoading: false });
  jest.mocked(useDetection).mockReturnValue(queryTestResult(saved));
  jest.mocked(useDetectionHealth).mockReturnValue(queryTestResult());
  jest.mocked(useWindowCost).mockReturnValue(queryTestResult());
  jest
    .mocked(useDetectionMutation)
    .mockReturnValue(mutationTestResult(jest.fn()));
});
it('withholds enable until the saved version is tested and invalidates a prior-version preview', () => {
  const view = renderWithMantine(<DetectionPage />);
  expect(
    screen.getByRole('button', { name: 'Enable detection' }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Complete preview' }));
  expect(
    screen.getByRole('button', { name: 'Enable detection' }),
  ).toBeEnabled();
  jest
    .mocked(useDetection)
    .mockReturnValue(queryTestResult({ ...saved, version: 4 }));
  view.rerender(
    <MantineProvider>
      <Notifications />
      <DetectionPage />
    </MantineProvider>,
  );
  expect(
    screen.getByRole('button', { name: 'Enable detection' }),
  ).toBeDisabled();
});
it('lets viewers read history without edit or state-change controls', () => {
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', can: () => false, isLoading: false });
  renderWithMantine(<DetectionPage />);
  expect(screen.getByText('Finding history')).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'Enable detection' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Complete preview' }),
  ).not.toBeInTheDocument();
});

it('requires a deliberate confirmation before deleting the current rule version', () => {
  const mutate = jest.fn();
  jest.mocked(useDetectionMutation).mockReturnValue(mutationTestResult(mutate));
  renderWithMantine(<DetectionPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Delete detection' }));
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm deletion' }));
  expect(mutate).toHaveBeenCalledWith(
    { action: 'delete', id: 'rule1', expectedVersion: 3 },
    expect.any(Object),
  );
});

it('does not carry a successful test to a different detection with the same version', () => {
  const view = renderWithMantine(<DetectionPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Complete preview' }));
  expect(
    screen.getByRole('button', { name: 'Enable detection' }),
  ).toBeEnabled();
  mockDetectionId = 'rule2';
  jest
    .mocked(useDetection)
    .mockReturnValue(queryTestResult({ ...saved, _id: 'rule2' }));
  view.rerender(
    <MantineProvider>
      <Notifications />
      <DetectionPage />
    </MantineProvider>,
  );
  expect(
    screen.getByRole('button', { name: 'Enable detection' }),
  ).toBeDisabled();
});

it('preserves an unknown mutation outcome when the response is lost', () => {
  jest.mocked(useDetectionMutation).mockReturnValue(
    mutationTestResult<
      ReturnType<typeof useDetectionMutation>['data'],
      DetectionAction
    >(jest.fn(), {
      error: new Error('Connection lost'),
      variables: {
        action: 'enabled',
        id: saved._id,
        expectedVersion: saved.version,
        enabled: true,
      },
    }),
  );
  renderWithMantine(<DetectionPage />);
  expect(
    screen.getAllByText('Reload the latest rule before retrying.'),
  ).toHaveLength(2);
  expect(
    screen.queryByText(/No state change was applied|No deletion was applied/),
  ).not.toBeInTheDocument();
});
