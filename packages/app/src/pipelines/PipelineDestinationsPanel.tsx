import { Badge, Card, ScrollArea, Stack, Table, Text } from '@mantine/core';

import type {
  PipelineDestination,
  PipelineDestinationKind,
  PipelineLegacyDestination,
  PipelineSignal,
} from './types';

type Capability = {
  label: string;
  maturity: Record<PipelineSignal, 'alpha' | 'beta' | 'stable'>;
  persistentQueue: boolean;
  replay: string;
};

const allMaturity = (value: 'alpha' | 'beta' | 'stable') => ({
  logs: value,
  metrics: value,
  traces: value,
});

const replayMayDuplicate = 'Replay may duplicate events';

export const destinationCapabilities: Record<
  PipelineDestinationKind,
  Capability
> = {
  clickhouse: {
    label: 'ClickHouse',
    maturity: { logs: 'beta', metrics: 'alpha', traces: 'beta' },
    persistentQueue: true,
    replay: 'Logs replay is idempotent by deterministic event ID',
  },
  'otlp-grpc': {
    label: 'OTLP gRPC',
    maturity: allMaturity('stable'),
    persistentQueue: true,
    replay: replayMayDuplicate,
  },
  'otlp-http': {
    label: 'OTLP HTTP',
    maturity: allMaturity('stable'),
    persistentQueue: true,
    replay: replayMayDuplicate,
  },
  kafka: {
    label: 'Kafka',
    maturity: allMaturity('beta'),
    persistentQueue: true,
    replay: 'Retained keyed replay supports consumer deduplication',
  },
  'lake-firehose': {
    label: 'Independent archive',
    maturity: allMaturity('alpha'),
    persistentQueue: true,
    replay: 'Typed native archive with immutable snapshot references',
  },
  'splunk-hec': {
    label: 'Splunk HEC',
    maturity: allMaturity('beta'),
    persistentQueue: true,
    replay: replayMayDuplicate,
  },
  s3: {
    label: 'S3',
    maturity: allMaturity('alpha'),
    persistentQueue: true,
    replay: 'Object replay may overwrite or duplicate data',
  },
  file: {
    label: 'File',
    maturity: allMaturity('alpha'),
    persistentQueue: false,
    replay: 'Append replay may duplicate data',
  },
};

const isTypedDestination = (
  destination: PipelineDestination | PipelineLegacyDestination,
): destination is PipelineDestination => 'destinationId' in destination;

const hasSecretReference = (destination: PipelineDestination) => {
  switch (destination.kind) {
    case 'otlp-grpc':
    case 'otlp-http':
      return destination.authorization != null;
    case 'kafka':
    case 'lake-firehose':
      return destination.sasl != null;
    case 'splunk-hec':
      return true;
    case 'clickhouse':
    case 's3':
    case 'file':
      return false;
  }
};

const signalLabel = (signal: PipelineSignal) =>
  signal === 'logs' ? 'Logs' : signal === 'metrics' ? 'Metrics' : 'Traces';

export default function PipelineDestinationsPanel({
  destinations,
}: {
  destinations: Array<PipelineDestination | PipelineLegacyDestination>;
}) {
  const typed = destinations.filter(isTypedDestination);
  if (typed.length === 0) return null;

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-label="Destination configuration"
    >
      <Stack gap="xs">
        <div>
          <Text component="h2" fw={600}>
            Destination configuration
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Stable delivery metadata only. Endpoints, secret names and runtime
            identities stay hidden.
          </Text>
        </div>
        <ScrollArea type="auto">
          <Table.ScrollContainer
            minWidth={780}
            type="native"
            tabIndex={0}
            aria-label="Destination configuration table"
          >
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th scope="col">Destination</Table.Th>
                  <Table.Th scope="col">Signals and maturity</Table.Th>
                  <Table.Th scope="col">Queue and retry</Table.Th>
                  <Table.Th scope="col">Replay and deduplication</Table.Th>
                  <Table.Th scope="col">Credentials</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {typed.map(destination => {
                  const capability = destinationCapabilities[destination.kind];
                  return (
                    <Table.Tr key={destination.destinationId}>
                      <Table.Td>
                        <Text fw={600} size="sm">
                          {destination.name}
                        </Text>
                        <Text size="xs">{capability.label}</Text>
                        <Badge size="xs" mt={4}>
                          {destination.enabled ? 'Enabled' : 'Disabled'}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        {destination.signals.map(signal => (
                          <Text size="xs" key={signal}>
                            {signalLabel(signal)} ·{' '}
                            {capability.maturity[signal]}
                          </Text>
                        ))}
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs">
                          {capability.persistentQueue
                            ? 'Durable delivery buffer · 1,000 item capacity'
                            : 'No durable delivery buffer'}
                        </Text>
                        <Text size="xs" c="var(--color-text-muted)">
                          {capability.persistentQueue
                            ? 'Bounded retry · 10 minute ceiling'
                            : 'Local append; no exporter retry'}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs">{capability.replay}</Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs">
                          {hasSecretReference(destination)
                            ? 'Secret reference configured'
                            : 'No secret reference'}
                        </Text>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </ScrollArea>
      </Stack>
    </Card>
  );
}
