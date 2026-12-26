import { useEffect, useState } from 'react';
import {
  RoleSchema,
  type UserRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import { Button, Group, Select, Text } from '@mantine/core';

import api from '@/api';
import { usePermissions } from '@/usePermissions';

export default function TeamMemberRoleControl({
  userId,
  role,
  onSaved,
}: {
  userId: string;
  role: UserRole;
  onSaved: () => void;
}) {
  const permissions = usePermissions();
  const change = api.useChangeTeamRole();
  const me = api.useMe();
  const [selected, setSelected] = useState<UserRole>(role);
  useEffect(() => {
    setSelected(role);
  }, [role]);
  const editable =
    permissions.can('team:manage') &&
    (permissions.role === 'owner' || (role !== 'admin' && role !== 'owner'));
  if (!editable) return <Text size="sm">{role}</Text>;
  const choices =
    permissions.role === 'owner'
      ? RoleSchema.options
      : ['viewer', 'analyst', 'operator'];
  return (
    <div>
      <Group wrap="nowrap" gap="xs">
        <Select
          aria-label="Team member role"
          value={selected}
          data={choices}
          allowDeselect={false}
          disabled={change.isPending}
          onChange={value => {
            const parsed = RoleSchema.safeParse(value);
            if (parsed.success) setSelected(parsed.data);
          }}
        />
        <Button
          variant="secondary"
          size="compact-sm"
          disabled={change.isPending || selected === role}
          onClick={() =>
            change.mutate(
              { userId, role: selected },
              {
                onSuccess: () => {
                  onSaved();
                  void me.refetch();
                },
              },
            )
          }
        >
          Save
        </Button>
      </Group>
      {change.isError && (
        <Text size="sm" c="red" role="alert">
          Role change was refused. An owner must manage privileged roles, and
          the team must retain an owner.
        </Text>
      )}
    </div>
  );
}
