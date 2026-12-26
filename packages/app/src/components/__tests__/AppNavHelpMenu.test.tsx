import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppNavHelpMenu } from '@/components/AppNav/AppNav.components';
import { AppNavContext } from '@/components/AppNav/AppNavContext';
import type { SourceOffer } from '@/sourceOffer';

import '@/setupTests';

jest.mock('next/router', () => ({
  useRouter: () => ({ basePath: '', pathname: '/', asPath: '/' }),
}));

const mockSource = jest.fn<SourceOffer, []>();
jest.mock('@/sourceOffer', () => ({ getSourceOffer: () => mockSource() }));

beforeEach(() => {
  mockSource.mockReturnValue({
    href: 'https://source.example.test/code',
    version: '0123456789ab',
    docs: {
      overview: 'https://source.example.test/code/README.md',
      setup: 'https://source.example.test/code/docs/getting-started.md',
    },
  });
});

const clients: QueryClient[] = [];

// JSDOM has no layout. Mantine's real Floating UI hide middleware otherwise
// treats the trigger as clipped even when the menu is opened. Model only the
// viewport/element geometry; keep the real menu, transition and visibility check.
beforeEach(() => {
  jest
    .spyOn(document.documentElement, 'clientWidth', 'get')
    .mockReturnValue(1024);
  jest
    .spyOn(document.documentElement, 'clientHeight', 'get')
    .mockReturnValue(768);
  jest
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const viewport =
        this === document.documentElement || this === document.body;
      const left = viewport ? 0 : 32;
      const top = viewport ? 0 : 100;
      const width = viewport ? 1024 : 240;
      const height = viewport ? 768 : 40;
      return {
        x: left,
        y: top,
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        toJSON: () => ({}),
      };
    });
});

afterEach(() => {
  clients.forEach(client => client.clear());
  clients.length = 0;
  jest.restoreAllMocks();
});

function renderHelp(isCollapsed: boolean) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  clients.push(client);
  return renderWithMantine(
    <QueryClientProvider client={client}>
      <AppNavContext.Provider value={{ isCollapsed, pathname: '/' }}>
        <AppNavHelpMenu version="unit-fixture" />
      </AppNavContext.Provider>
    </QueryClientProvider>,
  );
}

it('keeps the real collapsed Help button discoverable by accessible name', () => {
  renderHelp(true);

  expect(screen.getByRole('button', { name: 'Help' })).toBeVisible();
});

it('opens normal Help actions from the collapsed named button', async () => {
  const user = userEvent.setup();
  renderHelp(true);

  await user.click(screen.getByRole('button', { name: 'Help' }));

  expect(
    await screen.findByRole('menuitem', { name: 'Documentation' }),
  ).toHaveAttribute('href', 'https://source.example.test/code/README.md');
  await waitFor(() => {
    expect(
      screen.getByRole('menuitem', { name: 'Documentation' }),
    ).toBeVisible();
  });
  expect(
    screen.getByRole('menuitem', { name: 'Setup Instructions' }),
  ).toBeVisible();
  expect(screen.getByRole('menuitem', { name: "What's new" })).toBeVisible();
  await user.click(
    screen.getByRole('menuitem', { name: 'Keyboard shortcuts' }),
  );
  await waitFor(() => {
    expect(
      screen.getByRole('dialog', { name: 'Keyboard Shortcuts' }),
    ).toBeVisible();
  });
});

it('keeps the expanded Help button named and its actions reachable', async () => {
  const user = userEvent.setup();
  renderHelp(false);

  await user.click(screen.getByRole('button', { name: 'Help' }));

  await waitFor(() => {
    expect(
      screen.getByRole('menuitem', { name: 'Documentation' }),
    ).toBeVisible();
  });
  expect(
    screen.getByRole('menuitem', { name: 'Keyboard shortcuts' }),
  ).toBeVisible();
});

it.each(['{Enter}', ' '])(
  'keeps collapsed Help in the tab order and opens its menu with %s',
  async key => {
    const user = userEvent.setup();
    renderHelp(true);

    const trigger = screen.getByRole('button', { name: 'Help' });
    await user.tab();
    expect(trigger).toHaveFocus();

    await user.keyboard(key);

    await waitFor(() => {
      expect(
        screen.getByRole('menuitem', { name: 'Documentation' }),
      ).toBeVisible();
    });
  },
);

it('offers the source code of the running version', async () => {
  const user = userEvent.setup();
  renderHelp(false);

  await user.click(screen.getByRole('button', { name: 'Help' }));
  const link = await screen.findByRole('menuitem', { name: /Source code/ });
  expect(link).toHaveAttribute('href', 'https://source.example.test/code');
  expect(link).toHaveTextContent('Version 0123456789ab');
});

it('takes feedback in a dialog that opens from Help', async () => {
  const user = userEvent.setup();
  renderHelp(false);

  await user.click(screen.getByRole('button', { name: 'Help' }));
  await user.click(
    await screen.findByRole('menuitem', { name: 'Give feedback' }),
  );
  const good = await screen.findByRole('button', { name: 'Good' });
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  await user.click(good);
  expect(good).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByRole('button', { name: 'Send' }));
  expect(screen.getByRole('status')).toHaveTextContent('Thanks');
});

it('has no links to guides when it does not know where they are', async () => {
  mockSource.mockReturnValue({});
  const user = userEvent.setup();
  renderHelp(false);

  await user.click(screen.getByRole('button', { name: 'Help' }));
  await screen.findByRole('menuitem', { name: 'Keyboard shortcuts' });
  for (const name of ['Documentation', 'Setup Instructions', /Discord/])
    expect(screen.queryByRole('menuitem', { name })).not.toBeInTheDocument();
});
