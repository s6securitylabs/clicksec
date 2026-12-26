import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppNavContext } from '@/components/AppNav/AppNavContext';
import { AppNavFavorites } from '@/components/AppNav/AppNavFavorites';
import { AppNavLink } from '@/components/AppNav/AppNavLink';
import { isNavLinkActive, NAV_GROUPS } from '@/components/AppNav/navConfig';

import '@/setupTests';

it('keeps a collapsed navigation link named and marks the current page', () => {
  renderWithMantine(
    <AppNavContext value={{ isCollapsed: true, pathname: '/cases' }}>
      <AppNavLink label="Investigations" icon={<svg />} href="/cases" />
    </AppNavContext>,
  );
  expect(screen.getByRole('link', { name: 'Investigations' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

it.each([true, false])(
  'shows and reads out the firing count (collapsed: %s)',
  isCollapsed => {
    renderWithMantine(
      <AppNavContext value={{ isCollapsed, pathname: '/' }}>
        <AppNavLink
          label="Alerts"
          icon={<svg />}
          href="/alerts"
          count={{ text: '4', label: '4 firing', tone: 'danger' }}
        />
      </AppNavContext>,
    );
    expect(
      screen.getByRole('link', { name: /^Alerts\s*,\s*4 firing$/ }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('nav-link-alerts-count')).toHaveTextContent('4');
  },
);

it('gives every page its own icon', () => {
  const icons = NAV_GROUPS.flatMap(group => group.links).map(link => link.icon);
  const types = icons.map(icon =>
    icon != null && typeof icon === 'object' && 'type' in icon
      ? icon.type
      : undefined,
  );
  expect(new Set(types).size).toBe(icons.length);
});

it.each([
  ['/search', ['search']],
  ['/search/list', ['saved-searches']],
  ['/search/[savedSearchId]', ['saved-searches']],
  ['/dashboards/[dashboardId]', ['dashboards']],
  ['/kubernetes', ['dashboards']],
  ['/detections/[id]', ['detections']],
  ['/fleet/health', ['fleet-health']],
])('marks one entry for %s', (pathname, expected) => {
  const active = NAV_GROUPS.flatMap(group => group.links)
    .filter(link => isNavLinkActive(link, pathname, false))
    .map(link => link.id);
  expect(active).toEqual(expected);
});

describe('favourites', () => {
  const favorite = {
    id: 'one',
    name: 'Failed sign-ins',
    href: '/search/one',
    isActive: true,
    status: null,
  };
  const renderFavorites = (
    favorites: (typeof favorite)[],
    onToggle = jest.fn(),
  ) =>
    renderWithMantine(
      <AppNavContext value={{ isCollapsed: false, pathname: '/search' }}>
        <AppNavFavorites favorites={favorites} isExpanded onToggle={onToggle} />
      </AppNavContext>,
    );

  it('takes no room when there are none', () => {
    renderFavorites([]);
    expect(screen.queryByText('Favourites')).not.toBeInTheDocument();
  });

  it('can be folded with the keyboard', async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    renderFavorites([favorite], onToggle);
    const toggle = screen.getByRole('button', { name: 'Favourites' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard(' ');
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('link', { name: 'Failed sign-ins' }),
    ).toHaveAttribute('aria-current', 'page');
  });
});
