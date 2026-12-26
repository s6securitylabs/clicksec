import { screen, waitFor } from '@testing-library/react';

import {
  fetchWindowCost,
  useDetectionHealth,
  useWindowCost,
} from '@/detections/api';
import {
  FailingNotice,
  warnAboutWindowCost,
  windowCostMessage,
  WindowCostNotice,
} from '@/detections/WindowCost';
import { queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

const show = jest.fn();
jest.mock('@mantine/notifications', () => ({
  notifications: { show: (input: unknown) => show(input) },
}));
jest.mock('@/detections/api', () => ({
  fetchWindowCost: jest.fn(),
  useDetectionHealth: jest.fn(),
  useWindowCost: jest.fn(),
}));
beforeEach(() => jest.clearAllMocks());

const maxRows = 3_000_000;

it('says that a check will fail, with the figures', () => {
  expect(
    windowCostMessage({ result: 'too_large', rows: 3_500_000, maxRows }),
  ).toMatch(/about 3,500,000 rows\. The limit is 3,000,000\. .*fails/);
});
it('says that a window is read in parts', () => {
  expect(windowCostMessage({ result: 'in_parts', maxRows })).toMatch(
    /more than the limit of 3,000,000 rows\. .*in parts/,
  );
});
it.each(['fits', 'unknown'] as const)('says nothing about %s', result => {
  expect(windowCostMessage({ result, rows: 5, maxRows })).toBeUndefined();
});
it('shows the warning on the page of the rule', () => {
  jest
    .mocked(useWindowCost)
    .mockReturnValue(
      queryTestResult({ result: 'too_large' as const, maxRows }),
    );
  renderWithMantine(<WindowCostNotice id="rule1" version={2} />);
  expect(screen.getByText('This rule reads a lot of logs')).toBeInTheDocument();
  expect(useWindowCost).toHaveBeenCalledWith('rule1', 2);
});
it('warns after saving, and stays quiet if the estimate fails', async () => {
  jest
    .mocked(fetchWindowCost)
    .mockResolvedValueOnce({ result: 'too_large', maxRows })
    .mockRejectedValueOnce(new Error('down'));
  await warnAboutWindowCost('rule1');
  await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
  await warnAboutWindowCost('rule1');
  expect(show).toHaveBeenCalledTimes(1);
});
it.each([
  [2, false],
  [3, true],
])('after %s failures in a row: notice %s', (consecutiveFailures, shown) => {
  jest.mocked(useDetectionHealth).mockReturnValue(
    queryTestResult({
      status: 'failing',
      consecutiveFailures,
      failureCountIsLowerBound: false,
      firstFailedWindow: '2026-10-06T10:00:00Z',
      lastSuccessfulWindow: null,
    }),
  );
  renderWithMantine(<FailingNotice id="rule1" />);
  expect(screen.queryAllByText(/The last 3 checks failed/)).toHaveLength(
    shown ? 1 : 0,
  );
});
