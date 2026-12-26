import { PropsWithChildren } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';

import { hdxServer } from '@/api';
import { useCase, useCaseTimeline } from '@/cases/api';

jest.mock('@/api', () => ({ hdxServer: jest.fn() }));

function wrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } },
  });
  return ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status } });
}

function respond(read: () => Promise<unknown>) {
  jest
    .mocked(hdxServer)
    .mockImplementation(jest.fn().mockReturnValue({ json: read }));
}

beforeEach(() => jest.clearAllMocks());

describe.each([
  ['investigation', useCase],
  ['timeline', useCaseTimeline],
] as const)('%s loading', (_name, useRead) => {
  it.each([400, 401, 403, 404])(
    'shows permanent HTTP %i failure without retrying the request',
    async status => {
      const error = httpError(status);
      respond(() => Promise.reject(error));
      const { result } = renderHook(() => useRead('owned-case'), {
        wrapper: wrapper(),
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toBe(error);
      expect(hdxServer).toHaveBeenCalledTimes(1);
    },
  );

  it.each([408, 429, 503, undefined])(
    'retries transient HTTP %s or network failure and recovers',
    async status => {
      const error =
        status == null ? new Error('Network lost') : httpError(status);
      const read = jest
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ data: { _id: 'owned-case' } });
      respond(read);
      const { result } = renderHook(() => useRead('owned-case'), {
        wrapper: wrapper(),
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(hdxServer).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the existing three-retry bound for persistent transient failures', async () => {
    respond(() => Promise.reject(httpError(503)));
    const { result } = renderHook(() => useRead('owned-case'), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(hdxServer).toHaveBeenCalledTimes(4);
  });
});
