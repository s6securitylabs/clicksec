import { z } from 'zod';

export const RoleSchema = z.enum([
  'viewer',
  'analyst',
  'operator',
  'admin',
  'owner',
]);
export type UserRole = z.infer<typeof RoleSchema>;
export const PermissionSchema = z.enum([
  'telemetry:read',
  'investigation:write',
  'detection:write',
  'dashboard:write',
  'pipeline:write',
  'fleet:write',
  'team:manage',
  'credentials:manage',
  'governance:manage',
  'audit:read',
  'evidence:export',
]);
export type Permission = z.infer<typeof PermissionSchema>;

const analyst: Permission[] = [
  'telemetry:read',
  'investigation:write',
  'detection:write',
  'dashboard:write',
  'evidence:export',
];
const operator: Permission[] = [...analyst, 'pipeline:write', 'fleet:write'];
const roles = new Map<UserRole, readonly Permission[]>([
  ['viewer', ['telemetry:read']],
  ['analyst', analyst],
  ['operator', operator],
  ['admin', PermissionSchema.options],
  ['owner', PermissionSchema.options],
]);

export function permissionsForRole(role: UserRole): readonly Permission[] {
  return roles.get(role) ?? [];
}

export function can(role: UserRole, permission: Permission): boolean {
  return permissionsForRole(role).includes(permission);
}

/** Legacy users retain security work; historical operator flags never grant ownership. */
export function effectiveRole(user: {
  role?: unknown;
  lifecycleOperator?: boolean;
}): UserRole {
  if (user.role != null) {
    const parsed = RoleSchema.safeParse(user.role);
    return parsed.success ? parsed.data : 'viewer';
  }
  return user.lifecycleOperator === true ? 'operator' : 'analyst';
}
