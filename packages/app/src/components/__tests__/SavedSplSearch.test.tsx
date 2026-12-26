import React from 'react';
import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen } from '@testing-library/react';

import SavedSearchPage from '@/../pages/search/[savedSearchId]';
import { compiled, query } from '@/components/testSupport/splExecutionFixture';

import '@/setupTests';

const mockRequest = jest.fn();
const mockNativeSearch = jest.fn(() => <div>Native saved search</div>);
let mockId = 'saved-a';
let mockIdentity = {
  data: { id: 'user-a', team: { id: 'team-a' }, role: 'viewer' },
  isError: false,
};
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useMe: () => mockIdentity },
  hdxServer: (...args: unknown[]) => mockRequest(...args),
}));
jest.mock('@/DBSearchPage', () => ({
  __esModule: true,
  default: () => mockNativeSearch(),
}));
jest.mock('@/layout', () => ({ withAppNav: (page: React.ReactNode) => page }));
jest.mock('next/router', () => ({
  useRouter: () => ({ query: { savedSearchId: mockId } }),
}));
jest.mock('@/config', () => ({ IS_LOCAL_MODE: false }));
const saved = {
  id: 'saved-a',
  name: 'Saved authentication count',
  source: 'source-a',
  spl: compiled.provenance,
};
beforeEach(() => {
  mockRequest.mockReset();
  mockNativeSearch.mockClear();
  mockId = 'saved-a';
  mockIdentity = {
    data: { id: 'user-a', team: { id: 'team-a' }, role: 'viewer' },
    isError: false,
  };
});
it('loads original SPL and fixed time bounds without native auto-execution, then explicitly reinspects and reruns', async () => {
  mockRequest.mockReturnValueOnce({ json: async () => saved });
  renderWithMantine(<SavedSearchPage />);
  expect(await screen.findByRole('textbox', { name: 'SPL query' })).toHaveValue(
    query,
  );
  expect(screen.getByText(/Event time:/)).toHaveTextContent(
    compiled.provenance.time.from,
  );
  expect(mockNativeSearch).not.toHaveBeenCalled();
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByRole('button', { name: 'Run inspected SPL' }),
  ).not.toBeInTheDocument();
  mockRequest.mockReturnValueOnce({
    json: async () => ({ ...compiled, savedSearchId: 'saved-a' }),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  expect(
    await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).toHaveValue(compiled.sql);
  expect(mockRequest.mock.calls[1][0]).toBe('saved-search/saved-a/spl-preview');
  mockRequest.mockReturnValueOnce({
    json: async () => ({ data: [{ count: '9' }] }),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Run inspected SPL' }));
  expect(await screen.findByRole('cell', { name: '9' })).toBeInTheDocument();
  expect(mockRequest.mock.calls[2][1].json).toEqual({
    provenance: compiled.provenance,
    inspection: compiled.inspection,
    savedSearchId: 'saved-a',
  });
  expect(
    screen.queryByRole('button', { name: 'Save original SPL' }),
  ).not.toBeInTheDocument();
});
it('keeps ordinary saved searches on the native search page', async () => {
  mockRequest.mockReturnValueOnce({
    json: async () => ({ ...saved, spl: undefined }),
  });
  renderWithMantine(<SavedSearchPage />);
  expect(await screen.findByText('Native saved search')).toBeInTheDocument();
  expect(
    screen.queryByRole('textbox', { name: 'SPL query' }),
  ).not.toBeInTheDocument();
});
it('drops a pending saved query after session scope changes', async () => {
  let finish!: (value: typeof saved) => void;
  mockRequest.mockReturnValueOnce({
    json: () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  });
  const view = render(<SavedSearchPage />, { wrapper: MantineProvider });
  const signal = mockRequest.mock.calls[0][1].signal;
  mockIdentity.isError = true;
  view.rerender(<SavedSearchPage />);
  await act(async () => finish(saved));
  expect(signal.aborted).toBe(true);
  expect(
    screen.queryByRole('textbox', { name: 'SPL query' }),
  ).not.toBeInTheDocument();
  expect(mockNativeSearch).not.toHaveBeenCalled();
});

it('shows changed-dependency refusal without a rerun button or native fallback', async () => {
  mockRequest.mockReturnValueOnce({ json: async () => saved });
  renderWithMantine(<SavedSearchPage />);
  await screen.findByRole('textbox', { name: 'SPL query' });
  mockRequest.mockReturnValueOnce({
    json: async () => {
      throw {
        response: {
          json: async () => ({
            code: 'SPL_REINSPECT_REQUIRED',
            message: 'Mapping changed; inspect the original query in Search.',
          }),
        },
      };
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'SPL_REINSPECT_REQUIRED',
  );
  expect(screen.getByRole('textbox', { name: 'SPL query' })).toHaveValue(query);
  expect(
    screen.queryByRole('button', { name: 'Run inspected SPL' }),
  ).not.toBeInTheDocument();
  expect(mockNativeSearch).not.toHaveBeenCalled();
  expect(mockRequest).toHaveBeenCalledTimes(2);
});
