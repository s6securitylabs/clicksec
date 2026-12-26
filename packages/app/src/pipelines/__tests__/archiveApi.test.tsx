import { z } from 'zod';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';

import { hdxServer } from '@/api';
import { useArchiveActions } from '@/pipelines/archiveApi';

jest.mock('@/api', () => ({
  hdxServer: jest.fn(() => ({ json: async () => ({ id: 'owned' }) })),
}));

describe('archive mutation issue clock', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });
  it('issues fresh one-hour deadlines and idempotency keys for each export and restore with retries disabled', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    jest
      .spyOn(crypto, 'randomUUID')
      .mockReturnValueOnce('70000000-0000-4000-8000-000000000001')
      .mockReturnValueOnce('70000000-0000-4000-8000-000000000002');
    const client = new QueryClient();
    const { result, unmount } = renderHook(
      () => useArchiveActions('pipeline', 7, 'destination'),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await act(async () => {
      await result.current.create.mutateAsync({
        signal: 'logs',
        table: 'otel_logs',
        start: '2020-01-01T00:00:00Z',
        end: '2020-01-02T00:00:00Z',
        rowLimit: 100,
        byteLimit: 4194304,
      });
    });
    jest.setSystemTime(new Date('2026-10-06T12:10:00Z'));
    await act(async () => {
      await result.current.restore.mutateAsync('manifest');
    });
    const calls = jest.mocked(hdxServer).mock.calls;
    expect(calls).toHaveLength(2);
    const schema = z.object({
      deadline: z.string(),
      idempotencyKey: z.string(),
      expectedPipelineVersion: z.number(),
    });
    expect(schema.parse(calls[0][1]?.json)).toEqual({
      deadline: '2026-10-06T13:00:00.000Z',
      idempotencyKey: '70000000-0000-4000-8000-000000000001',
      expectedPipelineVersion: 7,
    });
    expect(schema.parse(calls[1][1]?.json)).toEqual({
      deadline: '2026-10-06T13:10:00.000Z',
      idempotencyKey: '70000000-0000-4000-8000-000000000002',
      expectedPipelineVersion: 7,
    });
    expect(calls.every(([, options]) => options?.retry === 0)).toBe(true);
    unmount();
    client.clear();
  });
});
