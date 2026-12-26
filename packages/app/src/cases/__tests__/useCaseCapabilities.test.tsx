import { renderHook } from '@testing-library/react';

import api from '@/api';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';
import { queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/api', () => ({
  __esModule: true,
  default: { useInstallation: jest.fn() },
}));

it.each([
  'full',
  'hot-evidence',
  'historical-findings',
  'unavailable',
] as const)('uses the server-declared %s scope', cases => {
  jest.mocked(api.useInstallation).mockReturnValue(
    queryTestResult({
      isTeamExisting: true,
      oidc: { enabled: false, providerName: '' },
      cases,
    }),
  );
  const { result } = renderHook(() => useCaseCapabilities());
  expect(result.current.available).toBe(cases !== 'unavailable');
  expect(result.current.full).toBe(cases === 'full');
  expect(result.current.hotEvidence).toBe(
    cases === 'full' || cases === 'hot-evidence',
  );
});

it.each([undefined, new Error('offline')])(
  'withholds case operations when capability data is missing or failed',
  error => {
    jest
      .mocked(api.useInstallation)
      .mockReturnValue(queryTestResult(undefined, error));
    const { result } = renderHook(() => useCaseCapabilities());
    expect(result.current.available).toBe(false);
    expect(result.current.full).toBe(false);
  },
);
