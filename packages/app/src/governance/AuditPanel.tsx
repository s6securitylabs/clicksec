import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Select,
  Stack,
  Table,
  Text,
} from '@mantine/core';

import EmptyState from '@/components/EmptyState';
import { type AuditOutcome, useAuditPage } from '@/governance/api';
import { usePermissions } from '@/usePermissions';

const outcomes = new Map<AuditOutcome, string>([
  ['pending', 'Outcome unknown'],
  ['allowed', 'Allowed'],
  ['denied', 'Denied'],
  ['failed', 'Failed'],
]);
export default function AuditPanel({ active }: { active: boolean }) {
  const permissions = usePermissions();
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const [outcome, setOutcome] = useState<AuditOutcome | undefined>();
  const enabled = active && permissions.can('audit:read');
  const query = useAuditPage({ enabled, cursor: pages.at(-1), outcome });
  if (!permissions.can('audit:read'))
    return (
      <Text>
        Administrator or owner access is required to view audit records.
      </Text>
    );
  return (
    <Stack>
      <Text>
        Audit records retain privileged requests and their observed outcomes. An
        unknown outcome needs reconciliation before assuming the action
        completed.
      </Text>
      <Group>
        <Select
          label="Outcome"
          value={outcome ?? 'all'}
          allowDeselect={false}
          data={[
            { value: 'all', label: 'All outcomes' },
            ...Array.from(outcomes, ([value, label]) => ({
              value,
              label,
            })),
          ]}
          onChange={value => {
            setOutcome(
              value === 'pending' ||
                value === 'allowed' ||
                value === 'denied' ||
                value === 'failed'
                ? value
                : undefined,
            );
            setPages([undefined]);
          }}
        />
        <Button
          variant="secondary"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh
        </Button>
      </Group>
      {query.isLoading && (
        <Group>
          <Loader size="sm" />
          <Text>Loading audit records…</Text>
        </Group>
      )}
      {query.isError && (
        <Alert
          variant="danger"
          role="alert"
          title="Could not load the audit records"
        >
          <Text>Check your access and the service connection, then retry.</Text>
          <Button variant="secondary" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </Alert>
      )}
      {!query.isLoading && !query.isError && query.data?.data.length === 0 && (
        <EmptyState
          title="No matching audit records"
          description="No audit records match this outcome. Choose another outcome or refresh to check for new records."
        />
      )}
      {!query.isError && query.data && (
        <Table.ScrollContainer minWidth={900}>
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                {[
                  'When',
                  'Actor',
                  'Action',
                  'Reason',
                  'Outcome',
                  'Correlation',
                ].map(label => (
                  <Table.Th key={label}>{label}</Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {query.data.data.map(record => (
                <Table.Tr key={record.id}>
                  <Table.Td>
                    <Text size="sm">
                      {new Date(record.createdAt).toLocaleString()}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm">{record.actorId}</Text>
                    <Text size="xs" c="dimmed">
                      {record.role} · {record.version}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm">{record.operation}</Text>
                    <Text size="xs" c="dimmed">
                      {record.permission}
                    </Text>
                    {record.resourceType && (
                      <Text size="xs">
                        {record.resourceType} · {record.resourceId}
                      </Text>
                    )}
                    {record.toVersion != null && (
                      <Text size="xs">
                        Version {record.fromVersion ?? 'unknown'} →{' '}
                        {record.toVersion}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Text
                      size="sm"
                      maw={250}
                      style={{ overflowWrap: 'anywhere' }}
                    >
                      {record.reason}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge
                      variant="light"
                      color={
                        record.outcome === 'allowed'
                          ? 'green'
                          : record.outcome === 'pending'
                            ? 'yellow'
                            : 'red'
                      }
                    >
                      {outcomes.get(record.outcome) ?? 'Outcome unknown'}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Text size="xs" style={{ overflowWrap: 'anywhere' }}>
                      {record.correlationId}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      <Group>
        <Button
          variant="secondary"
          disabled={pages.length === 1 || query.isFetching}
          onClick={() => setPages(current => current.slice(0, -1))}
        >
          Previous page
        </Button>
        <Text size="sm">Page {pages.length}</Text>
        <Button
          variant="secondary"
          disabled={
            !query.data?.nextCursor || query.isFetching || query.isError
          }
          onClick={() =>
            setPages(current => [...current, query.data?.nextCursor])
          }
        >
          Next page
        </Button>
      </Group>
    </Stack>
  );
}
