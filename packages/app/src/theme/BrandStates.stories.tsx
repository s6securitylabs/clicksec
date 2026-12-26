import React from 'react';
import {
  Alert,
  Anchor,
  Button,
  Group,
  Paper,
  ScrollArea,
  SimpleGrid,
  Skeleton,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconCloudOff,
  IconDatabaseOff,
  IconExclamationCircle,
  IconSearch,
} from '@tabler/icons-react';

import EmptyState from '@/components/EmptyState';
import { useBrandDisplayName } from '@/theme/ThemeProvider';

export default { title: 'Design Tokens/Brand states' };
const EVENTS = [
  {
    source: 'prod-gateway-eu-west-1',
    severity: 'Critical',
    service: 'identity-api',
    event: 'Repeated token validation failures from a new ASN',
    time: '12:41:09.328',
  },
  {
    source: 'cloudtrail-management',
    severity: 'Warning',
    service: 'aws-control-plane',
    event: 'IAM policy changed outside the approved deployment window',
    time: '12:39:44.102',
  },
  {
    source: 'kubernetes-audit',
    severity: 'Normal',
    service: 'payments-worker',
    event: 'Workload identity verified and request admitted',
    time: '12:38:17.816',
  },
] as const;

const LONG_SOURCE = 'production-kubernetes-audit-stream-us-east-1-primary';
const LONG_PIPELINE = 'normalize-enrich-detect-route-to-open-lake-primary';

const SEVERITIES = {
  Critical: { variant: 'danger', Icon: IconExclamationCircle },
  Warning: { variant: 'warning', Icon: IconAlertTriangle },
  Normal: { variant: 'success', Icon: IconCircleCheck },
} as const;

type StateSectionProps = React.PropsWithChildren<{
  state: string;
  title: string;
  description: string;
}>;

function StateSection({
  state,
  title,
  description,
  children,
}: StateSectionProps) {
  return (
    <Paper
      data-state={state}
      p="md"
      radius="md"
      style={{
        background: 'var(--color-bg-surface)',
        border: '1px solid var(--color-border)',
      }}
    >
      <Stack gap="sm">
        <div>
          <Text size="lg" fw={600}>
            {title}
          </Text>
          <Text size="xs" c="var(--color-text-muted)" mt="xxxs">
            {description}
          </Text>
        </div>
        {children}
      </Stack>
    </Paper>
  );
}

type SeverityValue = (typeof EVENTS)[number]['severity'];
function Severity({ severity }: { severity: SeverityValue }) {
  const { variant, Icon } = SEVERITIES[severity];
  return (
    <Text variant={variant} size="xs">
      <Group component="span" gap="xxxs" wrap="nowrap">
        <Icon size={14} aria-hidden="true" />
        <span>{severity}</span>
      </Group>
    </Text>
  );
}

function EventsTable() {
  return (
    <ScrollArea type="auto" scrollbarSize={8}>
      <Table striped highlightOnHover miw={760}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Time</Table.Th>
            <Table.Th>Severity</Table.Th>
            <Table.Th>Source</Table.Th>
            <Table.Th>Service</Table.Th>
            <Table.Th>Event</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {EVENTS.map(event => (
            <Table.Tr key={`${event.source}-${event.time}`}>
              <Table.Td>{event.time}</Table.Td>
              <Table.Td>
                <Severity severity={event.severity} />
              </Table.Td>
              <Table.Td>{event.source}</Table.Td>
              <Table.Td>{event.service}</Table.Td>
              <Table.Td>{event.event}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </ScrollArea>
  );
}

function TruncatedValue({ label, value }: { label: string; value: string }) {
  return (
    <Stack gap="xxxs" style={{ minWidth: 0 }}>
      <Text size="xs" c="var(--color-text-muted)">
        {label}
      </Text>
      <Tooltip label={value} multiline maw={420}>
        <Text truncate="end" title={value} fw={600}>
          {value}
        </Text>
      </Tooltip>
    </Stack>
  );
}

export function AllBrandStates() {
  const brandDisplayName = useBrandDisplayName();

  return (
    <Stack
      gap="lg"
      p="lg"
      style={{
        background: 'var(--color-bg-body)',
        color: 'var(--color-text)',
      }}
    >
      <StateSection
        state="populated"
        title="Populated"
        description="Representative security telemetry with varied severity and content length."
      >
        <EventsTable />
      </StateSection>

      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
        <StateSection
          state="zero"
          title="Zero"
          description="A legitimate zero remains visible and distinct from missing data."
        >
          <div>
            <Text size="xs" c="var(--color-text-muted)">
              Critical detections
            </Text>
            <Text size="xl" fw={600}>
              0
            </Text>
          </div>
        </StateSection>

        <StateSection
          state="unavailable"
          title="Null / unavailable"
          description="Missing data is explicit and never presented as a healthy empty state."
        >
          <Group
            gap="xs"
            p="sm"
            wrap="nowrap"
            style={{ background: 'var(--color-bg-muted)' }}
          >
            <IconCloudOff size={20} aria-hidden="true" />
            <div>
              <Text fw={600}>Data unavailable</Text>
              <Text size="xs" c="var(--color-text-muted)">
                The gateway has not reported pipeline health.
              </Text>
            </div>
          </Group>
        </StateSection>

        <StateSection
          state="error"
          title="Error"
          description="Operational failures pair semantic danger styling with an icon and text."
        >
          <Alert
            variant="danger"
            icon={<IconExclamationCircle size={18} />}
            title="Could not load detections"
          >
            The query failed before results were returned. Retry the request.
          </Alert>
        </StateSection>

        <StateSection
          state="empty"
          title="Empty"
          description="The shared EmptyState component carries the approved product copy."
        >
          <EmptyState
            icon={<IconDatabaseOff size={28} />}
            title="No data yet"
            description={`Connect a source to start sending telemetry to ${brandDisplayName}.`}
          />
        </StateSection>

        <StateSection
          state="loading"
          title="Loading"
          description="Existing skeletons inherit the active theme's reduced-motion behavior."
        >
          <Stack gap="xs" aria-label="Loading security events">
            <Skeleton height={12} width="42%" />
            <Skeleton height={34} />
            <Skeleton height={34} />
          </Stack>
        </StateSection>

        <StateSection
          state="long-content"
          title="Long content"
          description="Long source and pipeline names truncate while preserving the full value."
        >
          <TruncatedValue label="Source" value={LONG_SOURCE} />
          <TruncatedValue label="Pipeline" value={LONG_PIPELINE} />
        </StateSection>

        <StateSection
          state="focus"
          title="Focus"
          description="Traverse controls by keyboard to inspect the visible focus ring."
        >
          <Stack gap="sm">
            <Group align="end">
              <TextInput
                label="Search events"
                placeholder="service:identity-api"
                leftSection={<IconSearch size={16} />}
              />
              <Button variant="primary">Run search</Button>
              <Button variant="secondary">Clear</Button>
            </Group>
            <Tabs defaultValue="events">
              <Tabs.List>
                <Tabs.Tab value="events">Events</Tabs.Tab>
                <Tabs.Tab value="detections">Detections</Tabs.Tab>
              </Tabs.List>
            </Tabs>
            <Anchor href="#review-details">View review details</Anchor>
          </Stack>
        </StateSection>
      </SimpleGrid>

      <StateSection
        state="overflow"
        title="Overflow / viewport"
        description="At compact widths, the semantic table scrolls horizontally without clipping page chrome."
      >
        <EventsTable />
      </StateSection>
    </Stack>
  );
}
