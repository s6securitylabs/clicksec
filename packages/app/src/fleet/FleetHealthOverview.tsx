import {
  Alert,
  Card,
  Checkbox,
  SimpleGrid,
  Skeleton,
  Stack,
  Table,
  Text,
} from '@mantine/core';

import {
  fleetOcsfOption,
  fleetTopologyLabel,
  getFleetHealthTruth,
} from './fleetState';
import type { FleetContinuousBacklogAge, FleetSummary } from './types';

const deliveryAgeLabel = (age: FleetContinuousBacklogAge) => {
  if (age.status === 'clear') return 'Clear';
  if (age.status === 'unknown' || age.ageSeconds == null) {
    return 'Not observed';
  }
  if (age.status === 'stale')
    return `Stale · last measured ${age.ageSeconds} seconds`;
  if (age.status === 'lower-bound' || age.lowerBound) {
    return `At least ${age.ageSeconds} seconds · Lower bound`;
  }
  return `${age.ageSeconds} seconds · Measured`;
};

const StatusCard = ({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) => (
  <Card withBorder padding="sm">
    <Text size="xs" c="var(--color-text-muted)">
      {label}
    </Text>
    <Text size="lg" fw={600}>
      {value}
    </Text>
    <Text size="xs" c="var(--color-text-muted)">
      {detail}
    </Text>
  </Card>
);

export default function FleetHealthOverview({
  summary,
  loading,
  summaryError,
}: {
  summary?: FleetSummary;
  loading?: boolean;
  summaryError?: string;
}) {
  if (loading) {
    return (
      <section aria-label="Loading fleet health" aria-busy="true">
        <SimpleGrid cols={{ base: 1, xs: 2, lg: 5 }} spacing="sm">
          {Array.from({ length: 5 }, (_, index) => (
            <Card withBorder padding="sm" key={index} mih={86}>
              <Skeleton height={12} width="45%" mb="sm" />
              <Skeleton height={22} width="65%" />
            </Card>
          ))}
        </SimpleGrid>
      </section>
    );
  }

  if (summaryError != null) {
    return (
      <Alert
        title="Fleet health data unavailable"
        color="var(--color-text-danger)"
        role="alert"
      >
        {summaryError}
      </Alert>
    );
  }

  if (summary == null) return null;
  if (summary.totalAgents === 0) {
    return (
      <Alert title="No fleet health data">
        Enroll a collector before evaluating durable fleet state. Metric-source
        availability is shown separately below.
      </Alert>
    );
  }

  const truth = getFleetHealthTruth(summary);
  const roleTotal =
    summary.topology.roles.edge + summary.topology.roles.gateway;
  const unknownRoles = Math.max(0, summary.totalAgents - roleTotal);
  const versionRows = Object.entries(summary.agentVersions).sort(
    ([left], [right]) => left.localeCompare(right),
  );

  return (
    <Stack gap="sm">
      <section aria-labelledby="fleet-status-heading">
        <Text component="h2" id="fleet-status-heading" fw={600} mb="xs">
          Fleet status
        </Text>
        <SimpleGrid cols={{ base: 1, xs: 2, lg: 5 }} spacing="sm">
          <StatusCard
            label="Total agents"
            value={String(truth.total)}
            detail={`As of ${summary.asOf}`}
          />
          <StatusCard
            label="Healthy agents"
            value={
              truth.healthyTargeted == null
                ? '—'
                : String(truth.healthyTargeted)
            }
            detail={
              truth.healthyTargeted == null
                ? 'Data unavailable'
                : 'Server-reported all healthy'
            }
          />
          <StatusCard
            label="Drifted or unknown"
            value={String(truth.driftedOrUnknown)}
            detail="Converging is not healthy"
          />
          <StatusCard
            label="Stale"
            value={String(truth.stale)}
            detail="Never counted healthy"
          />
          <StatusCard
            label="Failed"
            value={String(truth.failed)}
            detail="Never counted healthy"
          />
        </SimpleGrid>
      </section>
      <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="sm">
        <Card
          component="section"
          withBorder
          padding="md"
          aria-labelledby="fleet-version-heading"
        >
          <Text component="h2" id="fleet-version-heading" fw={600} mb="xs">
            Reported agent versions
          </Text>
          <Table verticalSpacing={4}>
            <Table.Caption c="var(--color-text-muted)">
              Agent service version distribution
            </Table.Caption>
            <Table.Thead>
              <Table.Tr>
                <Table.Th scope="col">Version</Table.Th>
                <Table.Th scope="col">Agents</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {versionRows.map(([version, count]) => (
                <Table.Tr key={version}>
                  <Table.Td>
                    {version === 'unknown' ? 'Not reported' : version}
                  </Table.Td>
                  <Table.Td>{count}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
        <Card
          component="section"
          withBorder
          padding="md"
          aria-labelledby="fleet-topology-heading"
        >
          <Text component="h2" id="fleet-topology-heading" fw={600}>
            Configured topology
          </Text>
          <Text size="sm" fw={600} c="var(--color-text-warning)" mb="xs">
            {fleetTopologyLabel}
          </Text>
          <Text size="xs" c="var(--color-text-muted)" mb="xs">
            edge → gateway → ClickHouse describes configuration only; it is not
            a connectivity claim.
          </Text>
          <Table verticalSpacing={4}>
            <Table.Caption c="var(--color-text-muted)">
              Configured fleet roles
            </Table.Caption>
            <Table.Thead>
              <Table.Tr>
                <Table.Th scope="col">Role</Table.Th>
                <Table.Th scope="col">Agents</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              <Table.Tr>
                <Table.Td>Edge</Table.Td>
                <Table.Td>{summary.topology.roles.edge}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Td>Gateway</Table.Td>
                <Table.Td>{summary.topology.roles.gateway}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Td>Unknown</Table.Td>
                <Table.Td>{unknownRoles}</Table.Td>
              </Table.Tr>
            </Table.Tbody>
          </Table>
        </Card>
      </SimpleGrid>
      <Card
        component="section"
        withBorder
        padding="md"
        aria-labelledby="fleet-delivery-heading"
      >
        <Text component="h2" id="fleet-delivery-heading" fw={600}>
          Sampled delivery backlog age
        </Text>
        <Text size="lg" fw={600}>
          {deliveryAgeLabel(summary.continuousBacklogAge)}
        </Text>
        {summary.deliveryTelemetry.status !== 'complete' && (
          <Text size="sm" variant="warning">
            {summary.deliveryTelemetry.status === 'partial'
              ? 'Partial delivery telemetry'
              : 'Delivery telemetry not observed'}
          </Text>
        )}
        <Text size="sm">
          Observed at:{' '}
          {summary.continuousBacklogAge.observedAt ?? 'Not observed'}
        </Text>
        <Text size="sm">
          Precision: {summary.continuousBacklogAge.precisionSeconds} seconds
          {summary.continuousBacklogAge.lowerBound ? ' · lower bound' : ''}
        </Text>
        <Text size="xs" c="var(--color-text-muted)">
          Observed duration of a continuously non-empty destination queue run,
          with {summary.continuousBacklogAge.precisionSeconds}-second sampling
          precision. It can be a lower bound; it is not event latency or the age
          of the oldest queued item. Missing evidence is never shown as zero.
        </Text>
        <Text size="xs" c="var(--color-text-muted)">
          Delivery telemetry is visibility only and cannot authorize
          backlog-changing pipeline mutations in v1.
        </Text>
      </Card>
      <Card
        component="section"
        withBorder
        padding="md"
        aria-labelledby="fleet-format-heading"
      >
        <Text component="h2" id="fleet-format-heading" fw={600} mb="xs">
          Output format
        </Text>
        <Checkbox
          label={fleetOcsfOption.label}
          description={fleetOcsfOption.reason}
          disabled
          checked={false}
          onChange={() => undefined}
          styles={{ description: { color: 'var(--color-text-muted)' } }}
        />
      </Card>
    </Stack>
  );
}
