import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';

import api from '@/api';
import AppNav from '@/components/AppNav';

import '@/setupTests';

jest.mock('next/router', () => ({
  __esModule: true,
  default: { push: jest.fn() },
  useRouter: () => ({ pathname: '/search', query: {}, asPath: '/search' }),
}));
jest.mock('@hyperdx/browser', () => ({
  __esModule: true,
  default: {
    addAction: jest.fn(),
    enableAdvancedNetworkCapture: jest.fn(),
    setGlobalAttributes: jest.fn(),
  },
}));
jest.mock('@/api', () => ({ __esModule: true, default: { useMe: jest.fn() } }));
jest.mock('@/dashboard', () => ({ useDashboards: () => ({ data: [] }) }));
jest.mock('@/savedSearch', () => ({ useSavedSearches: () => ({ data: [] }) }));
jest.mock('@/favorites', () => ({ useFavorites: () => ({ data: [] }) }));
jest.mock('@/InstallInstructionsModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/OnboardingChecklist', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/UserPreferencesModal', () => ({
  UserPreferencesModal: () => null,
}));
jest.mock('@/detections/api', () => ({
  RULES_REFRESH_MS: 60_000,
  useDetections: () => ({}),
}));
jest.mock('@/theme/ThemeProvider', () => ({
  useWordmark: () => null,
  useLogomark: () => null,
  useAppTheme: () => ({ themeName: 'clicksec', theme: {} }),
  useBrandDisplayName: () => 'ClickSec',
}));

it('loads no outside script, even if an older server still asks for it', async () => {
  jest.mocked(api.useMe).mockReturnValue({
    data: {
      name: 'Synthetic Owner',
      email: 'owner@example.test',
      team: { name: 'Synthetic Team' },
      usageStatsEnabled: true,
    },
  } as unknown as ReturnType<typeof api.useMe>);

  renderWithMantine(
    <QueryClientProvider client={new QueryClient()}>
      <AppNav />
    </QueryClientProvider>,
  );

  expect(await screen.findByText('Team settings')).toBeInTheDocument();
  expect([...document.querySelectorAll('script')].map(s => s.src)).toEqual([]);
});
