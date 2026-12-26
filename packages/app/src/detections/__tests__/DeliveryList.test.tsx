import { fireEvent, screen } from '@testing-library/react';

import { useAlertDeliveries } from '@/detections/api';
import { DeliveryList } from '@/detections/DeliveryList';
import type { AlertDeliveries, AlertDelivery } from '@/detections/types';
import { queryTestResult } from '@/testUtils/queryFixtures';

import '@/setupTests';

jest.mock('@/detections/api', () => ({ useAlertDeliveries: jest.fn() }));

const show = (
  deliveries: Partial<AlertDelivery>[],
  senderRunning: boolean | null = true,
) => {
  jest.mocked(useAlertDeliveries).mockReturnValue(
    queryTestResult({
      limit: 50,
      senderRunning,
      data: deliveries.map((delivery, index) => ({
        id: `${index}`,
        kind: 'problem' as const,
        title: 'Failed logins',
        channelName: 'Response desk',
        state: 'sent' as const,
        attempts: 1,
        nextAttemptAt: null,
        createdAt: '2026-12-25T10:00:00Z',
        finishedAt: '2026-12-25T10:00:01Z',
        resultCode: null,
        lastTryCode: null,
        ...delivery,
      })),
    }),
  );
  return renderWithMantine(<DeliveryList id="alert1" />);
};

it('shows nothing for an alert that has sent nothing', () => {
  show([]);
  expect(screen.queryByText('Messages')).not.toBeInTheDocument();
});

it('shows what was sent, what was not and what is uncertain, with the reason', () => {
  show([
    { state: 'sent', kind: 'recovery' },
    { state: 'failed', resultCode: 'HTTP_404' },
    { state: 'uncertain', resultCode: 'TIMEOUT' },
    { state: 'cancelled', resultCode: 'PROBLEM_NOT_DELIVERED' },
    { state: 'failed', resultCode: 'MESSAGE_MISSING', kind: null, title: '' },
  ]);
  expect(screen.getByText('Sent')).toBeInTheDocument();
  expect(screen.getByText(/^Recovery · Response desk/)).toBeInTheDocument();
  expect(screen.getAllByText('Not sent')).toHaveLength(2);
  expect(
    screen.getByText('The receiver answered with status 404.'),
  ).toBeInTheDocument();
  expect(screen.getByText('Uncertain')).toBeInTheDocument();
  expect(
    screen.getByText('The receiver did not answer in time.'),
  ).toBeInTheDocument();
  expect(screen.getByText(/so it is not sent again/)).toBeInTheDocument();
  expect(screen.getByText('Not needed')).toBeInTheDocument();
  expect(screen.getByText(/^Message · Response desk/)).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

const waiting = {
  state: 'queued' as const,
  attempts: 2,
  finishedAt: null,
  nextAttemptAt: '2026-12-25T10:06:00Z',
  resultCode: 'ECONNREFUSED',
};

it('says why a message waits and when it is tried again', () => {
  show([waiting]);
  expect(screen.getByText('Waiting')).toBeInTheDocument();
  expect(
    screen.getByText('The connection failed (ECONNREFUSED).'),
  ).toBeInTheDocument();
  expect(screen.getByText(/Tried 2 times. Next try/)).toBeInTheDocument();
  expect(
    screen.queryByText('Waiting messages are not being sent'),
  ).not.toBeInTheDocument();
});

it.each([
  [waiting, false, 1],
  // Unknown is not the same as stopped.
  [waiting, null, 0],
  [{ state: 'sent' as const }, false, 0],
])(
  'warns only if a message waits and no sender runs (%j, %s)',
  (delivery, senderRunning, warnings) => {
    show([delivery], senderRunning);
    expect(
      screen.queryAllByText('Waiting messages are not being sent'),
    ).toHaveLength(warnings);
  },
);

it('says why a message was given up', () => {
  show([
    {
      state: 'failed',
      attempts: 4,
      resultCode: 'GAVE_UP',
      lastTryCode: 'HTTP_429',
      finishedAt: '2026-12-26T10:00:00Z',
    },
    { state: 'failed', attempts: 0, resultCode: 'GAVE_UP' },
    { state: 'uncertain', resultCode: 'UNKNOWN' },
  ]);
  expect(
    screen.getAllByText('It could not be sent within 24 hours.'),
  ).toHaveLength(2);
  expect(
    screen.getByText(
      'The last try: The receiver is getting too many messages.',
    ),
  ).toBeInTheDocument();
  expect(screen.getByText('Tried 4 times in 24 hours.')).toBeInTheDocument();
  expect(
    screen.getByText('It failed for an unknown reason.'),
  ).toBeInTheDocument();
});

it('shows five messages first, and warns about one that waits below them', () => {
  show([...Array.from({ length: 6 }, () => ({})), waiting], false);
  expect(screen.getAllByText('Sent')).toHaveLength(5);
  expect(
    screen.getByText('Waiting messages are not being sent'),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
  expect(screen.getAllByText('Sent')).toHaveLength(6);
  expect(screen.getByText('Waiting')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
  expect(screen.getAllByText('Sent')).toHaveLength(5);
});

it('says so when the messages cannot be loaded', () => {
  jest
    .mocked(useAlertDeliveries)
    .mockReturnValue(
      queryTestResult<AlertDeliveries>(undefined, new Error('offline')),
    );
  renderWithMantine(<DeliveryList id="alert1" />);
  expect(screen.getByText('Could not load messages')).toBeInTheDocument();
});
