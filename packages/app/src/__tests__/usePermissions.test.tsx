import type { MeApiResponse } from '@hyperdx/common-utils/dist/types';
import { renderHook } from '@testing-library/react';

import api from '@/api';
import { governanceIdentity } from '@/testUtils/governanceFixtures';
import { queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

jest.mock('@/api', () => ({ __esModule: true, default: { useMe: jest.fn() } }));

it('keeps mutations disabled while identity is unknown or loading', () => {
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult<MeApiResponse | null>(undefined, undefined, true),
    );
  const { result } = renderHook(usePermissions);
  expect(result.current.isLoading).toBe(true);
  expect(result.current.can('investigation:write')).toBe(false);
});

it('uses the server role for product controls', () => {
  jest
    .mocked(api.useMe)
    .mockReturnValue(
      queryTestResult<MeApiResponse | null>(governanceIdentity('analyst')),
    );
  const { result } = renderHook(usePermissions);
  expect(result.current.can('investigation:write')).toBe(true);
  expect(result.current.can('team:manage')).toBe(false);
});
