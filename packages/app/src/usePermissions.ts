import {
  can,
  type Permission,
  type UserRole,
} from '@hyperdx/common-utils/dist/governancePermissions';

import api from '@/api';
import { IS_LOCAL_MODE } from '@/config';

export function usePermissions() {
  const me = api.useMe();
  const role: UserRole = IS_LOCAL_MODE ? 'owner' : (me.data?.role ?? 'viewer');
  return {
    role,
    isLoading: me.isLoading,
    can: (permission: Permission) => !me.isLoading && can(role, permission),
  };
}
