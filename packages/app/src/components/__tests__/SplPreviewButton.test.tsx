import React, { useCallback, useState } from 'react';
import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen } from '@testing-library/react';

import SplPreviewButton from '@/components/SplPreviewButton';
import {
  compiled,
  query,
  range,
} from '@/components/testSupport/splExecutionFixture';
import { useLiveUpdate } from '@/hooks/useLiveUpdate';

import '@/setupTests';

const mockRequest = jest.fn();
let mockIdentity = {
  data: { id: 'user-a', team: { id: 'team-a' }, role: 'analyst' },
  isError: false,
};
jest.mock('@/api', () => ({
  __esModule: true,
  default: { useMe: () => mockIdentity },
  hdxServer: (...args: unknown[]) => mockRequest(...args),
}));
jest.mock('@/config', () => ({ IS_LOCAL_MODE: false }));
jest.mock('@mantine/hooks', () => ({
  ...jest.requireActual('@mantine/hooks'),
  useDocumentVisibility: () => 'visible',
  useNetwork: () => ({ online: true }),
}));
beforeEach(() => {
  mockRequest.mockReset();
  mockIdentity = {
    data: { id: 'user-a', team: { id: 'team-a' }, role: 'analyst' },
    isError: false,
  };
});

it('opens the Search preview, submits SPL separately, and shows exact SQL and its limits', async () => {
  mockRequest.mockReturnValue({ json: async () => compiled });
  renderWithMantine(<SplPreviewButton sourceId="source-a" dateRange={range} />);
  fireEvent.click(screen.getByRole('button', { name: 'SPL preview' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'SPL query' }), {
    target: { value: query },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  expect(
    await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).toHaveValue(compiled.sql);
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(mockRequest).toHaveBeenCalledWith(
    'sources/source-a/spl-preview',
    expect.objectContaining({
      searchParams: {
        query,
        from: range[0].toISOString(),
        to: range[1].toISOString(),
      },
      retry: 0,
    }),
  );
  expect(
    screen.getByText(/Splunk equivalence is unverified/),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Run inspected SPL' }),
  ).toBeEnabled();
});

it('shows a precise unsupported or dependency error and clears stale SQL when the draft changes', async () => {
  mockRequest.mockReturnValueOnce({ json: async () => compiled });
  renderWithMantine(<SplPreviewButton sourceId="source-a" dateRange={range} />);
  fireEvent.click(screen.getByRole('button', { name: 'SPL preview' }));
  const input = await screen.findByRole('textbox', { name: 'SPL query' });
  fireEvent.change(input, { target: { value: query } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
  fireEvent.change(input, {
    target: { value: 'index=authentication | lookup unavailable user' },
  });
  expect(
    screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).not.toBeInTheDocument();
  mockRequest.mockReturnValueOnce({
    json: async () => {
      throw {
        response: {
          json: async () => ({
            code: 'MISSING_LOOKUP',
            message: 'Lookup resolution is unavailable.',
            position: 23,
          }),
        },
      };
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'MISSING_LOOKUP at character 24: Lookup resolution is unavailable.',
  );
});

it('discards an in-flight response after source, time, or session scope changes', async () => {
  let finish!: (result: typeof compiled) => void;
  mockRequest.mockReturnValue({
    json: () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  });
  const view = render(
    <SplPreviewButton sourceId="source-a" dateRange={range} />,
    { wrapper: MantineProvider },
  );
  fireEvent.click(screen.getByRole('button', { name: 'SPL preview' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'SPL query' }), {
    target: { value: query },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  const signal = mockRequest.mock.calls[0][1].signal;
  mockIdentity = {
    data: { id: 'user-b', team: { id: 'team-b' }, role: 'analyst' },
    isError: false,
  };
  // Keep the actual Mantine provider mounted while changing the component props.
  view.rerender(
    <SplPreviewButton
      sourceId="source-b"
      dateRange={[range[0], new Date('2026-10-19T02:00:00.000Z')]}
    />,
  );
  await act(async () => finish(compiled));
  expect(signal.aborted).toBe(true);
  expect(
    screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).not.toBeInTheDocument();
});

function LiveSearch() {
  const [dates, setDates] = useState<[Date, Date]>(range);
  const onTimeRangeSelect = useCallback(
    (start: Date, end: Date) => setDates([start, end]),
    [],
  );
  useLiveUpdate({
    isLive: true,
    interval: 3600000,
    refreshFrequency: 10000,
    onTimeRangeSelect,
    pause: false,
  });
  return <SplPreviewButton sourceId="source-a" dateRange={dates} />;
}

it('preserves the draft and input focus across the default live refresh', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(range[1]);
  try {
    const view = render(<LiveSearch />, { wrapper: MantineProvider });
    fireEvent.click(screen.getByRole('button', { name: 'SPL preview' }));
    const input = await screen.findByRole('textbox', { name: 'SPL query' });
    fireEvent.change(input, { target: { value: query } });
    input.focus();
    act(() => jest.advanceTimersByTime(10000));
    expect(screen.getByRole('textbox', { name: 'SPL query' })).toHaveValue(
      query,
    );
    expect(input).toHaveFocus();
    expect(screen.getByText(/Event time:/)).toHaveTextContent(
      '2026-10-19T01:00:10.000Z',
    );
    view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

const nextRange: [Date, Date] = [
  range[0],
  new Date('2026-10-19T02:00:00.000Z'),
];
async function openDraft() {
  const view = render(
    <SplPreviewButton sourceId="source-a" dateRange={range} />,
    {
      wrapper: MantineProvider,
    },
  );
  fireEvent.click(screen.getByRole('button', { name: 'SPL preview' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'SPL query' }), {
    target: { value: query },
  });
  return view;
}

it('invalidates displayed SQL on a time-only change and resubmits the retained draft with new bounds', async () => {
  mockRequest.mockReturnValue({ json: async () => compiled });
  const view = await openDraft();
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
  view.rerender(<SplPreviewButton sourceId="source-a" dateRange={nextRange} />);
  expect(
    screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'SPL query' })).toHaveValue(query);
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
  expect(mockRequest.mock.calls[1][1].searchParams).toEqual({
    query,
    from: nextRange[0].toISOString(),
    to: nextRange[1].toISOString(),
  });
});

it.each(['success', 'error'])(
  'aborts a pending time-only preview and ignores its late %s',
  async outcome => {
    let finish!: (value: typeof compiled) => void;
    let reject!: (reason: unknown) => void;
    mockRequest.mockReturnValue({
      json: () =>
        new Promise((resolve, fail) => {
          finish = resolve;
          reject = fail;
        }),
    });
    const view = await openDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
    const signal = mockRequest.mock.calls[0][1].signal;
    view.rerender(
      <SplPreviewButton sourceId="source-a" dateRange={nextRange} />,
    );
    expect(signal.aborted).toBe(true);
    await act(async () => {
      if (outcome === 'success') finish(compiled);
      else
        reject({
          response: {
            json: async () => ({ code: 'OLD_ERROR', message: 'Stale request' }),
          },
        });
    });
    expect(screen.getByRole('textbox', { name: 'SPL query' })).toHaveValue(
      query,
    );
    expect(screen.getByRole('button', { name: 'Preview SQL' })).toBeEnabled();
    expect(
      screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  },
);

it.each(['source', 'user', 'team', 'session'])(
  'clears the draft and aborts pending work on a %s change',
  async scope => {
    let finish!: (value: typeof compiled) => void;
    mockRequest.mockReturnValue({
      json: () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    });
    const view = await openDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
    const signal = mockRequest.mock.calls[0][1].signal;
    if (scope === 'user') mockIdentity.data.id = 'user-b';
    if (scope === 'team') mockIdentity.data.team.id = 'team-b';
    if (scope === 'session') mockIdentity.isError = true;
    view.rerender(
      <SplPreviewButton
        sourceId={scope === 'source' ? 'source-b' : 'source-a'}
        dateRange={range}
      />,
    );
    expect(signal.aborted).toBe(true);
    await act(async () => finish(compiled));
    expect(
      screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
    ).not.toBeInTheDocument();
    if (scope === 'session') {
      expect(
        screen.queryByRole('textbox', { name: 'SPL query' }),
      ).not.toBeInTheDocument();
      mockIdentity.isError = false;
      view.rerender(<SplPreviewButton sourceId="source-a" dateRange={range} />);
    }
    expect(screen.getByRole('textbox', { name: 'SPL query' })).toHaveValue('');
  },
);

it('aborts a pending preview when the draft changes and ignores its late SQL', async () => {
  let finish!: (value: typeof compiled) => void;
  mockRequest.mockReturnValue({
    json: () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  });
  await openDraft();
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  const signal = mockRequest.mock.calls[0][1].signal;
  fireEvent.change(screen.getByRole('textbox', { name: 'SPL query' }), {
    target: { value: 'index=authentication' },
  });
  await act(async () => finish(compiled));
  expect(signal.aborted).toBe(true);
  expect(
    screen.queryByRole('textbox', { name: 'ClickHouse SQL preview' }),
  ).not.toBeInTheDocument();
});

it('runs the inspected query, displays returned rows, and saves the original SPL with its provenance', async () => {
  mockRequest.mockReturnValueOnce({ json: async () => compiled });
  await openDraft();
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
  expect(mockRequest).toHaveBeenCalledTimes(1);
  mockRequest.mockReturnValueOnce({
    json: async () => ({ data: [{ count: '7' }] }),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Run inspected SPL' }));
  expect(await screen.findByRole('cell', { name: '7' })).toBeInTheDocument();
  expect(mockRequest.mock.calls[1]).toEqual([
    'clickhouse-proxy/spl',
    expect.objectContaining({
      method: 'POST',
      json: {
        provenance: compiled.provenance,
        inspection: compiled.inspection,
      },
      retry: 0,
    }),
  ]);
  fireEvent.change(screen.getByRole('textbox', { name: 'Saved query name' }), {
    target: { value: 'Authentication count' },
  });
  mockRequest.mockReturnValueOnce({ json: async () => ({ id: 'saved-a' }) });
  fireEvent.click(screen.getByRole('button', { name: 'Save original SPL' }));
  expect(
    await screen.findByRole('link', { name: 'Open saved SPL' }),
  ).toHaveAttribute('href', '/search/saved-a');
  expect(mockRequest.mock.calls[2]).toEqual([
    'saved-search/spl',
    expect.objectContaining({
      method: 'POST',
      json: {
        name: 'Authentication count',
        tags: [],
        provenance: compiled.provenance,
        inspection: compiled.inspection,
      },
      retry: 0,
    }),
  ]);
});

it.each(['run', 'save'] as const)(
  'discards pending %s results when the query, time, source or session changes',
  async action => {
    for (const scope of ['query', 'time', 'source', 'session']) {
      mockRequest.mockReset();
      mockIdentity.isError = false;
      mockRequest.mockReturnValueOnce({ json: async () => compiled });
      const view = await openDraft();
      fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
      await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
      let finish!: (value: unknown) => void;
      mockRequest.mockReturnValueOnce({
        json: () =>
          new Promise(resolve => {
            finish = resolve;
          }),
      });
      if (action === 'save')
        fireEvent.change(
          screen.getByRole('textbox', { name: 'Saved query name' }),
          { target: { value: 'Saved' } },
        );
      fireEvent.click(
        screen.getByRole('button', {
          name: action === 'run' ? 'Run inspected SPL' : 'Save original SPL',
        }),
      );
      const signal = mockRequest.mock.calls[1][1].signal;
      if (scope === 'query')
        fireEvent.change(screen.getByRole('textbox', { name: 'SPL query' }), {
          target: { value: 'index=authentication | head 1' },
        });
      if (scope === 'session') mockIdentity.isError = true;
      if (scope !== 'query')
        view.rerender(
          <SplPreviewButton
            sourceId={scope === 'source' ? 'source-b' : 'source-a'}
            dateRange={scope === 'time' ? nextRange : range}
          />,
        );
      await act(async () =>
        finish(
          action === 'run'
            ? { data: [{ count: 'old result' }] }
            : { id: 'old-save' },
        ),
      );
      expect(signal.aborted).toBe(true);
      expect(
        screen.queryByRole('table', { name: 'SPL results' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('link', { name: 'Open saved SPL' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Run inspected SPL' }),
      ).not.toBeInTheDocument();
      view.unmount();
    }
  },
);

it('keeps capacity errors distinct and requires another inspection without automatic replay', async () => {
  mockRequest.mockReturnValueOnce({ json: async () => compiled });
  await openDraft();
  fireEvent.click(screen.getByRole('button', { name: 'Preview SQL' }));
  await screen.findByRole('textbox', { name: 'ClickHouse SQL preview' });
  mockRequest.mockReturnValueOnce({
    json: async () => {
      throw {
        response: {
          json: async () => ({
            message: 'Managed reader capacity is unavailable; retry the query',
          }),
        },
      };
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Run inspected SPL' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('capacity');
  expect(mockRequest).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByRole('table', { name: 'SPL results' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Run inspected SPL' }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Preview SQL' })).toBeEnabled();
});
