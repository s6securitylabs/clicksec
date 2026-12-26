import { StrictMode } from 'react';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { fireEvent, screen, waitFor } from '@testing-library/react';

import {
  type DetectionSummary,
  type PreviewInput,
  type PreviewResult,
  useDetectionCatalog,
  useDetectionMutation,
  useDetectionPreview,
} from '@/detections/api';
import { DetectionEditor } from '@/detections/DetectionEditor';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

jest.mock('@/detections/api', () => ({
  useDetectionCatalog: jest.fn(),
  useDetectionMutation: jest.fn(),
  useDetectionPreview: jest.fn(),
}));
const mutate = jest.fn();
const preview = jest.fn();
beforeAll(() =>
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: jest.fn(),
  }),
);
afterAll(() => Reflect.deleteProperty(Element.prototype, 'scrollIntoView'));
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(useDetectionCatalog).mockReturnValue(
    queryTestResult({
      savedSearches: [
        {
          _id: 'search1',
          name: 'Denied actions',
          source: 'source1',
          where: "Body = 'deny'",
          whereLanguage: 'sql' as const,
        },
      ],
      webhooks: [],
    }),
  );
  jest.mocked(useDetectionMutation).mockReturnValue(mutationTestResult(mutate));
  jest.mocked(useDetectionPreview).mockReturnValue(mutationTestResult(preview));
});

it('keeps the maintained dashboard authoring path reachable for tile detections', () => {
  const detection: DetectionSummary = {
    _id: 'tile-rule',
    version: 1,
    enabled: false,
    state: 'OK',
    name: 'Dashboard detection',
    source: 'tile',
    dashboardId: 'owned-dashboard',
    tileId: 'tile1',
    interval: '1m',
    threshold: 0,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
  };
  renderWithMantine(
    <DetectionEditor detection={detection} onSaved={jest.fn()} />,
  );
  expect(screen.getByRole('link', { name: 'Open dashboard' })).toHaveAttribute(
    'href',
    '/dashboards/owned-dashboard',
  );
});
it('saves a disabled draft with its own source-scoped predicate and no notification destination', async () => {
  renderWithMantine(<DetectionEditor onSaved={jest.fn()} />);
  fireEvent.change(screen.getByLabelText('Detection name'), {
    target: { value: 'Denied exports' },
  });
  fireEvent.click(screen.getByRole('combobox', { name: 'Saved search' }));
  fireEvent.click(screen.getByRole('option', { name: 'Denied actions' }));
  await waitFor(() =>
    expect(screen.getByLabelText('First-stage predicate')).toHaveValue(
      "Body = 'deny'",
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save disabled draft' }));
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'create',
      definition: expect.objectContaining({
        name: 'Denied exports',
        savedSearchId: 'search1',
        channel: { type: null },
        query: expect.objectContaining({ where: "Body = 'deny'" }),
      }),
    }),
    expect.any(Object),
  );
});
it('shows refusal limits and preserves the draft when preview fails', () => {
  jest.mocked(useDetectionPreview).mockReturnValue(
    mutationTestResult<PreviewResult, PreviewInput>(preview, {
      error: new Error('Correlation input exceeds the 5000-event limit'),
      variables: {
        savedSearchId: 'search1',
        detection: {
          interval: '1m',
          threshold: 0,
          thresholdType: AlertThresholdType.ABOVE,
        },
        from: '2026-10-06T10:00:00Z',
        to: '2026-10-06T10:01:00Z',
      },
    }),
  );
  renderWithMantine(<DetectionEditor onSaved={jest.fn()} />);
  expect(screen.getByText(/5,000 events/)).toBeInTheDocument();
  expect(
    screen.getByText(/Closed windows are not replayed/),
  ).toBeInTheDocument();
  expect(screen.getByText('Could not test detection')).toBeInTheDocument();
  expect(screen.queryByText('No matches')).not.toBeInTheDocument();
});

it('keeps both authored preview dates when React replays an input update', () => {
  const detection: DetectionSummary = {
    _id: 'owned-rule',
    version: 1,
    enabled: false,
    state: 'OK',
    name: 'Owned preview',
    source: 'saved_search',
    savedSearchId: 'search1',
    interval: '1m',
    threshold: 0,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
  };
  renderWithMantine(
    <StrictMode>
      <DetectionEditor detection={detection} onSaved={jest.fn()} />
    </StrictMode>,
  );
  const from = '2026-10-07T07:00:00.000Z';
  const to = '2026-10-07T07:01:00.000Z';
  fireEvent.change(screen.getByLabelText('Preview from (UTC)'), {
    target: { value: from },
  });
  fireEvent.change(screen.getByLabelText('Preview to (UTC)'), {
    target: { value: to },
  });
  expect(screen.getByLabelText('Preview from (UTC)')).toHaveValue(from);
  expect(screen.getByLabelText('Preview to (UTC)')).toHaveValue(to);
  fireEvent.click(screen.getByRole('button', { name: 'Test detection' }));
  expect(preview).toHaveBeenCalledWith(
    expect.objectContaining({ savedSearchId: 'search1', from, to }),
    expect.any(Object),
  );
});

it('opens a rule without a name, as the alert dialog makes it', () => {
  const detection: DetectionSummary = {
    _id: 'dialog-rule',
    version: 1,
    enabled: true,
    state: 'OK',
    name: null,
    source: 'saved_search',
    savedSearchId: 'search1',
    interval: '6h',
    threshold: 1,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
    query: null,
  };
  renderWithMantine(
    <DetectionEditor detection={detection} onSaved={jest.fn()} />,
  );
  expect(screen.getByLabelText('Detection name')).toHaveValue('');
  expect(
    screen.getByRole('button', { name: 'Save disabled draft' }),
  ).toBeDisabled();
});
