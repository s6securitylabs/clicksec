import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';

import { useFiringCount } from '@/components/AppNav/useFiringCount';

const mockAnswer = jest.fn();
jest.mock('@/api', () => ({
  hdxServer: () => ({ json: async () => mockAnswer() }),
}));

function renderCount(answer: unknown) {
  mockAnswer.mockReturnValue(answer);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderHook(() => useFiringCount(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

it.each([{}, null, { data: null }])(
  'does not crash or look healthy when the answer has no list: %j',
  async answer => {
    const { result } = renderCount(answer);
    await waitFor(() => expect(result.current?.text).toBe('?'));
  },
);

it('counts the firing rules of a normal answer', async () => {
  const { result } = renderCount({
    data: [{ _id: 'a', enabled: true, state: 'ALERT' }],
    total: 1,
    limit: 200,
  });
  await waitFor(() => expect(result.current?.text).toBe('1'));
});
