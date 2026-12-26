import { formatDistanceToNow } from 'date-fns';
import {
  Alert,
  Badge,
  Button,
  Group,
  ScrollArea,
  Skeleton,
  Stack,
  Table,
  Text,
} from '@mantine/core';
import { IconChevronRight, IconRefresh } from '@tabler/icons-react';

import { fleetHealthProofLabel } from './fleetState';
import type { FleetAgent, FleetUpgradeProjection } from './types';

import styles from './fleet.module.scss';

type Props = {
  agents?: FleetAgent[];
  upgradeByAgent?: Record<string, FleetUpgradeProjection | undefined>;
  loading?: boolean;
  error?: string;
  hasNext: boolean;
  hasPrevious: boolean;
  onNext: () => void;
  onPrevious: () => void;
  onRetry: () => void;
  onSelect: (agent: FleetAgent) => void;
};

const EMPTY_UPGRADES: Record<string, FleetUpgradeProjection | undefined> = {};

const display = (value: string | number | null | undefined) =>
  value == null || value === '' ? 'Not reported' : String(value);
const titleCase = (value: string) =>
  value.replaceAll('-', ' ').replace(/^./, first => first.toUpperCase());

const EvidenceValue = ({ value }: { value?: string | number | null }) => {
  const full = display(value);
  return (
    <span className={styles.truncated} title={full} aria-label={full}>
      {full}
    </span>
  );
};

const LastSeen = ({ agent }: { agent: FleetAgent }) => {
  const date = new Date(agent.lastSeen);
  const relative = Number.isNaN(date.getTime())
    ? 'Unknown'
    : formatDistanceToNow(date, { addSuffix: true });
  return (
    <Stack gap={0}>
      <Text size="xs">{relative}</Text>
      <Text size="xs" c="var(--color-text-muted)" title={agent.lastSeen}>
        {agent.lastSeen}
      </Text>
      {agent.freshness === 'stale' && (
        <Text size="xs" c="var(--color-text-warning)">
          Stale
        </Text>
      )}
    </Stack>
  );
};

export default function AgentTable({
  agents,
  upgradeByAgent = EMPTY_UPGRADES,
  loading,
  error,
  hasNext,
  hasPrevious,
  onNext,
  onPrevious,
  onRetry,
  onSelect,
}: Props) {
  return (
    <section aria-labelledby="fleet-inventory-title">
      <Group justify="space-between" mb="xs">
        <Text component="h2" id="fleet-inventory-title" fw={600}>
          Agent inventory
        </Text>
        <Text size="xs" c="var(--color-text-muted)">
          Server-paginated · up to 50 agents per page
        </Text>
      </Group>
      {error != null && (
        <Alert
          title="Fleet data unavailable"
          variant="light"
          mb="sm"
          color="var(--color-text-danger)"
        >
          <Stack gap="xs" align="flex-start">
            <Text size="sm">{error}</Text>
            <Button
              variant="secondary"
              size="xs"
              leftSection={<IconRefresh size={14} />}
              onClick={onRetry}
            >
              Retry
            </Button>
          </Stack>
        </Alert>
      )}
      <ScrollArea
        type="auto"
        className={styles.tableRegion}
        role="region"
        aria-label="Scrollable fleet agents table"
        tabIndex={0}
      >
        <Table
          striped
          highlightOnHover
          verticalSpacing="xs"
          horizontalSpacing="sm"
          miw={960}
        >
          <Table.Caption>Fleet agents</Table.Caption>
          <Table.Thead>
            <Table.Tr>
              {[
                'Agent identity',
                'Role and labels',
                'Agent version',
                'Last seen',
                'Drift',
                'Configuration evidence',
                'Rollout',
                'Actions',
              ].map(label => (
                <Table.Th scope="col" key={label}>
                  {label}
                </Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {loading ? (
              Array.from({ length: 4 }, (_, index) => (
                <Table.Tr key={index} aria-label="Loading fleet">
                  <Table.Td colSpan={8}>
                    <Skeleton height={28} />
                  </Table.Td>
                </Table.Tr>
              ))
            ) : agents?.length === 0 ? (
              <Table.Tr>
                <Table.Td colSpan={8}>
                  <Stack align="center" gap={4} py="xl">
                    <Text fw={600}>No enrolled agents</Text>
                    <Text size="sm" c="var(--color-text-muted)">
                      Issue an enrollment token to connect the first collector.
                    </Text>
                  </Stack>
                </Table.Td>
              </Table.Tr>
            ) : (
              agents?.map(agent => {
                const upgrade = upgradeByAgent[agent.instanceUid];
                const labels = Object.entries(agent.labels)
                  .map(([key, value]) => `${key}=${value}`)
                  .join(', ');
                return (
                  <Table.Tr
                    key={agent.instanceUid}
                    tabIndex={0}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect(agent);
                      }
                    }}
                    onClick={() => onSelect(agent)}
                  >
                    <Table.Td>
                      <EvidenceValue value={agent.instanceUid} />
                    </Table.Td>
                    <Table.Td>
                      <Stack gap={1}>
                        <Text size="xs">{titleCase(agent.role)}</Text>
                        <EvidenceValue value={labels || undefined} />
                      </Stack>
                    </Table.Td>
                    <Table.Td>
                      <EvidenceValue value={upgrade?.version.reported} />
                    </Table.Td>
                    <Table.Td>
                      <LastSeen agent={agent} />
                    </Table.Td>
                    <Table.Td>
                      <Badge variant="outline" size="sm">
                        {titleCase(agent.drift)}
                      </Badge>
                    </Table.Td>
                    <Table.Td>
                      <Stack gap={1}>
                        <Text size="xs">
                          Desired {display(agent.desiredConfigVersion)} ·
                          Offered {display(agent.configVersion)}
                        </Text>
                        <EvidenceValue value={agent.reportedHash} />
                        <Text size="xs">
                          {fleetHealthProofLabel(agent.healthProof)}
                        </Text>
                      </Stack>
                    </Table.Td>
                    <Table.Td>
                      <Badge variant="outline" size="sm">
                        {titleCase(agent.rollout)}
                      </Badge>
                    </Table.Td>
                    <Table.Td>
                      <Button
                        variant="secondary"
                        size="compact-xs"
                        rightSection={<IconChevronRight size={13} />}
                        onClick={event => {
                          event.stopPropagation();
                          onSelect(agent);
                        }}
                        aria-label={`View details for ${agent.instanceUid}`}
                      >
                        Details
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                );
              })
            )}
          </Table.Tbody>
        </Table>
      </ScrollArea>
      <Group justify="flex-end" mt="sm">
        <Button
          variant="secondary"
          size="xs"
          onClick={onPrevious}
          disabled={!hasPrevious || loading}
        >
          Previous page
        </Button>
        <Button
          variant="secondary"
          size="xs"
          onClick={onNext}
          disabled={!hasNext || loading}
        >
          Next page
        </Button>
      </Group>
    </section>
  );
}
