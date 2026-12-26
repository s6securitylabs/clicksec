import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { screen } from '@testing-library/react';

import {
  type DetectionAction,
  type DetectionSummary,
  useDetectionMutation,
  useDetectionVersions,
} from '@/detections/api';
import { DetectionVersions } from '@/detections/DetectionOperations';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/detections/api', () => ({
  useDetectionMutation: jest.fn(),
  useDetectionVersions: jest.fn(),
}));

it('preserves uncertainty when a rollback response is lost', () => {
  const detection: DetectionSummary = {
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
  };
  jest.mocked(useDetectionVersions).mockReturnValue(queryTestResult([]));
  jest.mocked(useDetectionMutation).mockReturnValue(
    mutationTestResult<
      ReturnType<typeof useDetectionMutation>['data'],
      DetectionAction
    >(jest.fn(), {
      error: new Error('Response lost after rollback'),
      variables: {
        action: 'rollback',
        id: 'rule1',
        expectedVersion: 3,
        targetVersion: 1,
      },
    }),
  );
  renderWithMantine(<DetectionVersions detection={detection} canEdit />);
  expect(
    screen.getByText(/Reload the latest rule before retrying/),
  ).toBeVisible();
  expect(screen.queryByText(/No rollback was applied/)).not.toBeInTheDocument();
});
