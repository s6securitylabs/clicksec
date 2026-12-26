import {
  Alert,
  Card,
  ScrollArea,
  Skeleton,
  Stack,
  Table,
  Text,
} from '@mantine/core';

import type {
  ContinuousBacklogAge,
  DeliveryAvailability,
  DestinationDeliveryStatus,
  PipelineDeliveryStatus,
  SignalFailureEvidence,
} from './deliveryTypes';
import type { PipelineUiError } from './types';

const titleCase = (value: string) =>
  `${value.charAt(0).toUpperCase()}${value.slice(1).replaceAll('-', ' ')}`;

const availabilityRank: Record<
  Exclude<DeliveryAvailability, 'disabled'>,
  number
> = {
  healthy: 0,
  unknown: 1,
  stale: 2,
  degraded: 3,
  failing: 4,
};

export const deriveWorstAvailability = (
  destinations: DestinationDeliveryStatus[],
): Exclude<DeliveryAvailability, 'disabled'> => {
  const statuses = destinations
    .filter(destination => destination.enabled)
    .map(destination => destination.effectiveStatus)
    .filter(
      (status): status is Exclude<DeliveryAvailability, 'disabled'> =>
        status !== 'disabled',
    );
  const first = statuses.at(0);
  if (first == null) return 'unknown';
  return statuses
    .slice(1)
    .reduce(
      (worst, status) =>
        availabilityRank[status] > availabilityRank[worst] ? status : worst,
      first,
    );
};

const evidenceFor = (destination: DestinationDeliveryStatus) =>
  Object.values(destination.signals)
    .map(signal => signal?.failureEvidence)
    .filter((value): value is SignalFailureEvidence => value != null);

const retryLabel = (evidence: SignalFailureEvidence[]) => {
  const retrying = evidence.filter(item => item.retry.status === 'retrying');
  if (retrying.length > 0) {
    let count = 0;
    for (const item of retrying) {
      if (item.retry.inFlightRequests == null)
        return 'Retrying · count not observed';
      count += item.retry.inFlightRequests;
    }
    return `Retrying · ${count} in flight`;
  }
  return evidence.length > 0 &&
    evidence.every(item => item.retry.status === 'idle')
    ? 'Idle'
    : 'Not observed';
};

const terminalLabel = (evidence: SignalFailureEvidence[]) => {
  const observed = evidence.filter(item => item.terminal.status === 'observed');
  if (observed.length > 0) {
    let count = 0;
    for (const item of observed) {
      if (item.terminal.failed == null)
        return 'Terminal failure observed · count not observed';
      count += item.terminal.failed;
    }
    return `${count} terminal failures`;
  }
  return evidence.length > 0 &&
    evidence.every(item => item.terminal.status === 'clear')
    ? 'Clear'
    : 'Not observed';
};

const overflowLabel = (evidence: SignalFailureEvidence[]) => {
  const observed = evidence.filter(
    item => item.overflow.status === 'proven-drop',
  );
  if (observed.length > 0) {
    let count = 0;
    for (const item of observed) {
      if (item.overflow.dropped == null)
        return 'Proven enqueue drop · count not observed';
      count += item.overflow.dropped;
    }
    return `${count} proven enqueue drops`;
  }
  return evidence.length > 0 &&
    evidence.every(item => item.overflow.status === 'clear')
    ? 'Clear'
    : 'Not observed';
};

const throughputLabel = (destination: DestinationDeliveryStatus) => {
  const values = Object.values(destination.signals)
    .map(signal => signal?.throughputPerSecond)
    .filter((value): value is number => value != null);
  return values.length === 0
    ? 'Not observed'
    : `${values.reduce((sum, value) => sum + value, 0).toLocaleString()}/s${destination.measurementUnit === 'archive-records' ? ' archive records' : ''}`;
};

const queueLabel = (destination: DestinationDeliveryStatus) => {
  const { size, capacity, pressure } = destination.queue;
  if (size == null || capacity == null || pressure == null)
    return 'Not observed';
  return `${size.toLocaleString()} / ${capacity.toLocaleString()} · ${Math.round(
    pressure * 100,
  )}%`;
};

export const backlogStatusLabel = (age: ContinuousBacklogAge) => {
  switch (age.status) {
    case 'clear':
      return 'Clear';
    case 'measured':
      return 'Measured';
    case 'lower-bound':
      return 'Lower bound';
    case 'stale':
      return 'Stale';
    case 'unknown':
      return 'Not observed';
  }
};

const backlogValue = (age: ContinuousBacklogAge) => {
  if (age.status === 'clear') return 'Queue is empty';
  if (age.ageSeconds == null) return titleCase(age.reason ?? 'missing series');
  return `${age.lowerBound ? 'At least ' : ''}${age.ageSeconds.toLocaleString()} seconds`;
};

const DeliveryRow = ({
  destination,
}: {
  destination: DestinationDeliveryStatus;
}) => {
  const evidence = evidenceFor(destination);
  const age = destination.continuousBacklogAge;
  return (
    <Table.Tr data-testid="delivery-destination-row">
      <Table.Td>
        <Text fw={600} size="sm">
          {destination.name}
        </Text>
        <Text size="xs">{titleCase(destination.kind)}</Text>
      </Table.Td>
      <Table.Td>
        <Text size="sm">{titleCase(destination.effectiveStatus)}</Text>
        <Text size="xs" c="var(--color-text-muted)">
          {queueLabel(destination)}
        </Text>
      </Table.Td>
      <Table.Td>
        <Text size="sm">
          {titleCase(destination.telemetry.completeness)} telemetry
        </Text>
        <Text size="xs">{titleCase(destination.telemetry.freshness)}</Text>
      </Table.Td>
      <Table.Td>
        <Text size="xs">{retryLabel(evidence)}</Text>
        <Text size="xs">{terminalLabel(evidence)}</Text>
        <Text size="xs">{overflowLabel(evidence)}</Text>
      </Table.Td>
      <Table.Td>{throughputLabel(destination)}</Table.Td>
      <Table.Td>
        <Text size="sm">{backlogStatusLabel(age)}</Text>
        <Text size="xs">{backlogValue(age)}</Text>
        <Text size="xs">Observed at: {age.observedAt ?? 'Not observed'}</Text>
        <Text size="xs">
          Precision: {age.precisionSeconds} seconds
          {age.lowerBound ? ' · lower bound' : ''}
        </Text>
      </Table.Td>
    </Table.Tr>
  );
};

export default function PipelineDeliveryPanel({
  delivery,
  loading,
  error,
}: {
  delivery?: PipelineDeliveryStatus;
  loading?: boolean;
  error?: PipelineUiError;
}) {
  if (loading) {
    return (
      <Card
        component="section"
        withBorder
        padding="md"
        aria-label="Loading delivery status"
        aria-busy="true"
      >
        <Skeleton height={22} width="35%" mb="sm" />
        <Skeleton height={120} />
      </Card>
    );
  }
  if (error != null) {
    return (
      <Alert variant="danger" title="Delivery status unavailable" role="alert">
        {error.message}. No missing value has been treated as zero.
      </Alert>
    );
  }
  if (delivery == null) return null;
  const overall = deriveWorstAvailability(delivery.destinations);

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-labelledby="pipeline-delivery-heading"
    >
      <Stack gap="xs">
        <div>
          <Text component="h2" id="pipeline-delivery-heading" fw={600}>
            Delivery status
          </Text>
          <Text size="sm" fw={600}>
            Overall availability: {titleCase(overall)}
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Sampled backlog age is the observed duration of a continuously
            non-empty queue run, with{' '}
            {delivery.destinations[0]?.continuousBacklogAge.precisionSeconds ??
              15}
            -second sampling precision. It can be a lower bound; it is not event
            latency or the age of the oldest queued item.
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            No generic payload DLQ exists. Terminal send failure is not
            relabelled as a proven drop; only official enqueue loss is proven
            drop evidence.
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Delivery telemetry is visibility only and cannot authorize
            backlog-changing pipeline mutations in v1.
          </Text>
        </div>
        <ScrollArea type="auto">
          <Table.ScrollContainer
            minWidth={900}
            type="native"
            tabIndex={0}
            aria-label="Delivery status table"
          >
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th scope="col">Destination</Table.Th>
                  <Table.Th scope="col">Availability and queue</Table.Th>
                  <Table.Th scope="col">Telemetry</Table.Th>
                  <Table.Th scope="col">Failure evidence</Table.Th>
                  <Table.Th scope="col">Throughput</Table.Th>
                  <Table.Th scope="col">Sampled backlog age</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {delivery.destinations.map(destination => (
                  <DeliveryRow
                    key={destination.destinationId}
                    destination={destination}
                  />
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </ScrollArea>
      </Stack>
    </Card>
  );
}
