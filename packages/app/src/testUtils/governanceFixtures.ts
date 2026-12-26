import type { UserRole } from '@hyperdx/common-utils/dist/governancePermissions';
import { MeApiResponseSchema } from '@hyperdx/common-utils/dist/types';

export const governanceIdentity = (role: UserRole) =>
  MeApiResponseSchema.parse({
    accessKey: 'fixture-access-key',
    createdAt: '2026-10-06T12:00:00Z',
    email: 'fixture@example.test',
    id: 'fixture-user',
    name: 'Fixture',
    role,
    team: {
      id: 'fixture-team',
      name: 'Fixture team',
      apiKey: 'fixture-team-key',
    },
    aiAssistantEnabled: false,
  });
