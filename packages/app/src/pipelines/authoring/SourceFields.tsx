import {
  Checkbox,
  Group,
  NumberInput,
  Select,
  Stack,
  TextInput,
} from '@mantine/core';

import type { PipelineSecret, PipelineSource } from '@/pipelines/types';

import KafkaSourceFields from './KafkaSourceFields';
import StringListField from './StringListField';

type Props = {
  source: PipelineSource;
  secrets: PipelineSecret[];
  onChange: (patch: Record<string, unknown>) => void;
};

const HOST_METRIC_SCRAPERS = [
  'cpu',
  'disk',
  'filesystem',
  'load',
  'memory',
  'network',
  'paging',
  'processes',
];

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(item => String(item)) : [];

const asNumber = (value: unknown): number | string =>
  typeof value === 'number' || typeof value === 'string' ? value : '';

/**
 * The typed, source-specific fields for one source.
 *
 * Every field here maps to exactly one field of the server's discriminated
 * source schema. Before this existed the UI pinned ports, globs, units, brokers
 * and topics to hard-coded defaults, which is the FIN-01 defect: an operator
 * could pick a source kind but never configure it.
 */
export default function SourceFields({ source, secrets, onChange }: Props) {
  switch (source.kind) {
    case 'otlp':
      return null;

    case 'syslog':
      return (
        <Group grow align="flex-start">
          <Select
            label="Protocol"
            data={['tcp', 'udp']}
            value={String(source.protocol ?? 'tcp')}
            allowDeselect={false}
            onChange={value => value != null && onChange({ protocol: value })}
          />
          <Select
            label="Syslog format"
            data={['rfc3164', 'rfc5424']}
            value={String(source.format ?? 'rfc5424')}
            allowDeselect={false}
            onChange={value => value != null && onChange({ format: value })}
          />
          <NumberInput
            label="Listen port"
            description="1024–65535"
            min={1024}
            max={65535}
            value={asNumber(source.listenPort)}
            onChange={value => onChange({ listenPort: value })}
          />
        </Group>
      );

    case 'filelog':
      return (
        <Stack>
          <StringListField
            label="Include path"
            description="Absolute paths or globs the agent tails."
            values={asStrings(source.include)}
            onChange={include => onChange({ include })}
          />
          <Select
            label="First file read"
            description="Saved offsets take precedence after restart."
            data={[
              { value: 'end', label: 'New lines only' },
              { value: 'beginning', label: 'Existing and new lines' },
            ]}
            value={String(source.startAt ?? 'end')}
            allowDeselect={false}
            onChange={value => value != null && onChange({ startAt: value })}
          />
        </Stack>
      );

    case 'journald':
      return (
        <StringListField
          label="Unit"
          description="Exact systemd unit names, for example ssh.service."
          values={asStrings(source.units)}
          onChange={units => onChange({ units })}
        />
      );

    case 'windowseventlog':
      return (
        <TextInput
          label="Channel"
          description="Windows event channel, for example Security."
          value={String(source.channel ?? '')}
          onChange={event => onChange({ channel: event.currentTarget.value })}
        />
      );

    case 'kafka':
      return (
        <KafkaSourceFields
          source={source}
          secrets={secrets}
          onChange={onChange}
        />
      );

    case 'webhook':
      return (
        <Group grow align="flex-start">
          <NumberInput
            label="Listen port"
            description="1024–65535"
            min={1024}
            max={65535}
            value={asNumber(source.listenPort)}
            onChange={value => onChange({ listenPort: value })}
          />
          <TextInput
            label="Webhook path"
            description="Must start with / and cannot traverse."
            value={String(source.path ?? '')}
            onChange={event => onChange({ path: event.currentTarget.value })}
          />
        </Group>
      );

    case 'kubernetes':
      return (
        <Select
          label="Collection mode"
          description="Cluster reads the API server; kubelet reads the node."
          data={['cluster', 'kubelet']}
          value={String(source.mode ?? 'cluster')}
          allowDeselect={false}
          onChange={value => value != null && onChange({ mode: value })}
        />
      );

    case 'hostmetrics':
      return (
        <Checkbox.Group
          label="Scrapers"
          description="At least one host metric scraper."
          value={asStrings(source.scrapers)}
          onChange={scrapers => onChange({ scrapers })}
        >
          <Group gap="sm" mt={4}>
            {HOST_METRIC_SCRAPERS.map(scraper => (
              <Checkbox key={scraper} value={scraper} label={scraper} />
            ))}
          </Group>
        </Checkbox.Group>
      );

    default:
      return null;
  }
}
