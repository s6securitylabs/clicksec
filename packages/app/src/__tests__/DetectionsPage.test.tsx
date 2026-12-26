import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { fireEvent, screen, within } from '@testing-library/react';

import api from '@/api';
import {
  type DetectionList,
  type DetectionSummary,
  useDetections,
  useSenderRunning,
} from '@/detections/api';
import DetectionsPage from '@/DetectionsPage';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@/setupTests';

jest.mock('@/layout', () => ({ withAppNav: (page: unknown) => page }));
jest.mock('@/components/PageHeader', () => ({
  PageHeader: ({ title }: { title: string }) => <div>{title}</div>,
}));
jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useAlerts: jest.fn() },
}));
jest.mock('@/detections/api', () => ({
  useDetections: jest.fn(),
  useSenderRunning: jest.fn(),
  useDetectionCatalog: () => ({
    data: {
      savedSearches: [{ _id: 'search', name: 'Failed sign-ins', source: 's' }],
      webhooks: [{ _id: 'hook', name: 'On call', service: 'generic' }],
    },
  }),
}));
const rule = (
  name: string,
  input: Partial<DetectionSummary> = {},
): DetectionSummary => ({
  _id: name,
  name,
  source: 'saved_search',
  savedSearchId: 'search',
  interval: '5m',
  threshold: 10_000,
  thresholdType: AlertThresholdType.BELOW,
  channel: { type: 'webhook', webhookId: 'hook' },
  version: 3,
  enabled: true,
  state: 'OK',
  ...input,
});
const showRules = (rules: DetectionSummary[], total = rules.length) => {
  jest
    .mocked(useDetections)
    .mockReturnValue(queryTestResult({ data: rules, total, limit: 200 }));
  renderWithMantine(<DetectionsPage />);
};
beforeEach(() => {
  jest.mocked(api.useAlerts).mockReturnValue(queryTestResult());
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', can: () => false, isLoading: false });
  jest
    .mocked(useDetections)
    .mockReturnValue(queryTestResult({ data: [], total: 0, limit: 200 }));
  jest.mocked(useSenderRunning).mockReturnValue(queryTestResult(true));
});
it.each([
  [false, 1],
  [true, 0],
  [null, 0],
])('warns only when no messages are being sent (running=%s)', (running, n) => {
  jest
    .mocked(useSenderRunning)
    .mockReturnValue(queryTestResult<boolean | null>(running));
  renderWithMantine(<DetectionsPage />);
  expect(
    screen.queryAllByText('Messages of alerts are not being sent'),
  ).toHaveLength(n);
});
it('lets viewers read without offering create controls', () => {
  renderWithMantine(<DetectionsPage />);
  expect(screen.getByText('No detections yet')).toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: 'Create detection' }),
  ).not.toBeInTheDocument();
});
it('shows list errors separately from an empty list', () => {
  jest
    .mocked(useDetections)
    .mockReturnValue(
      queryTestResult<DetectionList>(undefined, new Error('offline')),
    );
  renderWithMantine(<DetectionsPage />);
  expect(screen.getByText('Could not load detections')).toBeInTheDocument();
  expect(screen.queryByText('No detections yet')).not.toBeInTheDocument();
});
it('lets an operator retry a failed list request', () => {
  const result = queryTestResult<DetectionList>(
    undefined,
    new Error('offline'),
  );
  jest.mocked(useDetections).mockReturnValue(result);
  renderWithMantine(<DetectionsPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry detections' }));
  expect(result.refetch).toHaveBeenCalledTimes(1);
});
it('puts what needs attention first and says it in words', () => {
  showRules([
    rule('quiet'),
    rule('off', { enabled: false, state: 'ALERT' }),
    rule('silent', { state: 'INSUFFICIENT_DATA' }),
    rule('loud', { state: 'ALERT', channel: { type: null } }),
  ]);
  const rows = screen.getAllByRole('row').slice(1);
  expect(
    rows.map(row => within(row).getAllByRole('link')[0].textContent),
  ).toEqual(['loud', 'silent', 'quiet', 'off']);
  expect(rows[0]).toHaveTextContent('Firing');
  expect(rows[0]).toHaveTextContent('Nobody');
  expect(rows[1]).toHaveTextContent('No data');
  expect(rows[1]).toHaveTextContent('On call');
  expect(rows[2]).toHaveTextContent('Fires below 10,000');
  expect(rows[2]).toHaveTextContent('Failed sign-ins');
});
it('marks a rule whose newest message did not arrive', () => {
  const { _id, name, interval, threshold, thresholdType } =
    rule('dead channel');
  const item = {
    ...{ _id, name, interval, threshold, thresholdType },
    channel: { type: 'webhook' },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    history: [],
    undelivered: true,
  };
  jest.mocked(api.useAlerts).mockReturnValue(queryTestResult({ data: [item] }));
  showRules([rule('dead channel'), rule('fine')]);
  expect(screen.getAllByText('Not delivered')).toHaveLength(1);
});
it('narrows the list by name', () => {
  showRules([rule('sign-ins'), rule('mail')]);
  fireEvent.change(screen.getByRole('textbox', { name: 'Search rules' }), {
    target: { value: 'mai' },
  });
  expect(screen.getByText('mail')).toBeInTheDocument();
  expect(screen.queryByText('sign-ins')).not.toBeInTheDocument();
});
it('says when some detections are not listed', () => {
  showRules([rule('one')], 201);
  expect(screen.getByText('Showing 1 of 201')).toBeInTheDocument();
});
