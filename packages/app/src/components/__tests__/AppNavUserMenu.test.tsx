import React from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppNavUserMenu } from '@/components/AppNav/AppNav.components';
import { AppNavContext } from '@/components/AppNav/AppNavContext';

import '@/setupTests';

const renderAppNavUserMenu = (userName?: string) => {
  return renderWithMantine(
    <AppNavContext.Provider value={{ isCollapsed: false, pathname: '/' }}>
      <AppNavUserMenu userName={userName} teamName="HyperDX" />
    </AppNavContext.Provider>,
  );
};

describe('AppNavUserMenu', () => {
  it('renders initials for multi-word names with extra whitespace', () => {
    renderAppNavUserMenu('  Ada   Lovelace  ');

    expect(screen.getByText('AL')).toBeInTheDocument();
    expect(screen.getByText(/Ada\s+Lovelace/)).toBeInTheDocument();
  });

  it('falls back to the default user label for blank names', () => {
    renderAppNavUserMenu('   ');

    expect(screen.getByText('U')).toBeInTheDocument();
    expect(screen.getByText('User')).toBeInTheDocument();
  });

  it('exposes a named button in the keyboard tab order', async () => {
    const user = userEvent.setup();
    renderAppNavUserMenu('Ada Lovelace');

    const trigger = screen.getByRole('button', { name: 'Open user menu' });
    await user.tab();

    expect(trigger).toHaveFocus();
  });

  it.each(['{Enter}', ' '])(
    'opens the menu with %s so User preferences is reachable',
    async key => {
      const user = userEvent.setup();
      renderAppNavUserMenu('Ada Lovelace');

      const trigger = screen.getByRole('button', { name: 'Open user menu' });
      trigger.focus();
      await user.keyboard(key);

      expect(trigger).toHaveAttribute('aria-expanded', 'true');

      const userPreferences = await screen.findByTestId(
        'user-preferences-menu-item',
      );
      await user.keyboard('{ArrowDown}{ArrowDown}');

      expect(userPreferences).toHaveRole('menuitem');
      expect(userPreferences).toHaveTextContent('User preferences');
      expect(userPreferences).toHaveFocus();
    },
  );
});
