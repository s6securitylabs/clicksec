import { HTTPError } from 'ky';
import { notifications } from '@mantine/notifications';
import { QueryClient } from '@tanstack/react-query';

import { isBusyError, watchForBusyServer } from '@/utils/busyMessage';

jest.mock('ky', () => ({
  HTTPError: class extends Error {
    constructor(public response: unknown) {
      super('Request failed');
    }
  },
}));
jest.mock('@mantine/notifications', () => ({
  notifications: { show: jest.fn() },
}));

const answer = (status: number, headers: Record<string, string> = {}) => {
  const Mocked = HTTPError as unknown as new (response: unknown) => HTTPError;
  return new Mocked({ status, headers: new Map(Object.entries(headers)) });
};
const busy = answer(503, { 'Retry-After': '1' });

beforeEach(() => jest.mocked(notifications.show).mockClear());

it('recognizes the busy answer, also inside the error of a chart', () => {
  expect(isBusyError(busy)).toBe(true);
  const inner = new Error(
    '{"message":"The server is busy. Try again in a moment."}',
  );
  expect(isBusyError(new Error('Query failed', { cause: inner }))).toBe(true);
  expect(isBusyError(answer(503))).toBe(false);
  expect(isBusyError(answer(401))).toBe(false);
  expect(isBusyError(new Error('Syntax error'))).toBe(false);
  expect(isBusyError(undefined)).toBe(false);
});

it('tells the user when a read or a change is refused, and not for other errors', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 1 } },
  });
  const stop = watchForBusyServer(client);
  const read = (key: string, error: Error) =>
    client
      .fetchQuery({
        queryKey: [key],
        retry: 1,
        queryFn: () => Promise.reject(error),
      })
      .catch(() => undefined);

  await read('other', answer(500));
  expect(notifications.show).not.toHaveBeenCalled();
  await read('busy', busy);
  expect(notifications.show).toHaveBeenCalledTimes(2);
  expect(notifications.show).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'server-busy' }),
  );

  await client
    .getMutationCache()
    .build(client, { mutationFn: () => Promise.reject(busy) })
    .execute(undefined)
    .catch(() => undefined);
  expect(notifications.show).toHaveBeenCalledTimes(3);
  stop();
  await read('later', busy);
  expect(notifications.show).toHaveBeenCalledTimes(3);
  client.clear();
});
