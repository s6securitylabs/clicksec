import { HTTPError } from 'ky';
import { notifications } from '@mantine/notifications';
import type { QueryClient } from '@tanstack/react-query';

// The API sends this text when it has too much to do, see its requestLimit.ts.
const BUSY_TEXT = 'The server is busy.';

export function isBusyError(error: unknown): boolean {
  if (error instanceof HTTPError) {
    return (
      error.response.status === 503 && error.response.headers.has('Retry-After')
    );
  }
  // Charts and searches wrap the answer of the API in errors of their own.
  for (let i = 0; i < 5 && error instanceof Error; i++) {
    if (error.message.includes(BUSY_TEXT)) return true;
    error = error.cause;
  }
  return false;
}

/** Shows one message, however many requests were refused. */
export function showWhenBusy(error: unknown) {
  if (!isBusyError(error)) return;
  notifications.show({
    id: 'server-busy',
    color: 'yellow',
    title: 'The server is busy',
    message:
      'Some things could not be loaded or saved. Wait a moment, then try again. You are still signed in.',
    autoClose: 10_000,
  });
}

/** Also tells the user while a request is still being repeated. */
export function watchForBusyServer(queryClient: QueryClient) {
  const stopQueries = queryClient.getQueryCache().subscribe(event => {
    if (
      event.type === 'updated' &&
      (event.action.type === 'failed' || event.action.type === 'error')
    ) {
      showWhenBusy(event.action.error);
    }
  });
  const stopMutations = queryClient.getMutationCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'error') {
      showWhenBusy(event.action.error);
    }
  });
  return () => {
    stopQueries();
    stopMutations();
  };
}
