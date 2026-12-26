import { Group, Select, Stack, Text, TextInput } from '@mantine/core';

import type { PipelineDestination, PipelineSecret } from '@/pipelines/types';

import SecretRefField from './SecretRefField';
import StringListField from './StringListField';

type Props = {
  destination: PipelineDestination;
  secrets: PipelineSecret[];
  onChange: (patch: Record<string, unknown>) => void;
};

const ENDPOINT_DESCRIPTION =
  'Public HTTPS endpoint on the deployment’s destination hostname allowlist. The server rejects anything else.';

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(item => String(item)) : [];

/**
 * Typed fields for one destination kind. Secret-bearing fields go through
 * SecretRefField, so only a reference name is ever held in UI state.
 */
export default function DestinationFields({
  destination,
  secrets,
  onChange,
}: Props) {
  switch (destination.kind) {
    case 'clickhouse':
      return null;

    case 'otlp-grpc':
    case 'otlp-http':
      return (
        <Stack gap="sm">
          <TextInput
            label="Endpoint"
            description={
              destination.kind === 'otlp-http'
                ? `Use “managed-gateway” for this deployment’s own gateway. ${ENDPOINT_DESCRIPTION}`
                : ENDPOINT_DESCRIPTION
            }
            value={destination.endpoint}
            onChange={event =>
              onChange({ endpoint: event.currentTarget.value })
            }
          />
          <SecretRefField
            label="Authorization secret"
            secrets={secrets}
            value={destination.authorization}
            clearable
            onChange={authorization => onChange({ authorization })}
          />
        </Stack>
      );

    case 'kafka':
    case 'lake-firehose':
      return (
        <Stack gap="sm">
          <StringListField
            label="Broker"
            description="tls:// URL with an explicit port, on the destination hostname allowlist."
            values={asStrings(destination.brokers)}
            onChange={brokers => onChange({ brokers })}
          />
          {destination.kind === 'lake-firehose' && (
            <Text size="xs" c="dimmed">
              Topics and tables are assigned to this team by the archive
              service. Native signal data is retained in the archive.
            </Text>
          )}
          {destination.kind === 'kafka' && (
            <Group grow align="flex-start">
              {(['logs', 'metrics', 'traces'] as const).map(signal => (
                <TextInput
                  key={signal}
                  label={`${signal} topic`}
                  value={destination.topics[signal]}
                  onChange={event =>
                    onChange({
                      topics: {
                        ...destination.topics,
                        [signal]: event.currentTarget.value,
                      },
                    })
                  }
                />
              ))}
            </Group>
          )}
          <Group grow align="flex-start">
            <Select
              label="SASL mechanism"
              data={['plain', 'scram_sha_256', 'scram_sha_512']}
              value={destination.sasl?.mechanism ?? null}
              placeholder="No SASL"
              clearable
              onChange={mechanism =>
                onChange({
                  sasl:
                    mechanism == null
                      ? undefined
                      : {
                          username: '',
                          password: { secretRef: { kind: 'env', name: '' } },
                          ...destination.sasl,
                          mechanism,
                        },
                })
              }
            />
            <TextInput
              label="SASL username"
              disabled={destination.sasl == null}
              value={destination.sasl?.username ?? ''}
              onChange={event =>
                destination.sasl != null &&
                onChange({
                  sasl: {
                    ...destination.sasl,
                    username: event.currentTarget.value,
                  },
                })
              }
            />
          </Group>
          {destination.sasl != null && (
            <SecretRefField
              label="SASL password secret"
              secrets={secrets}
              value={destination.sasl.password}
              onChange={password =>
                destination.sasl != null &&
                onChange({
                  sasl: {
                    ...destination.sasl,
                    password: password ?? {
                      secretRef: { kind: 'env', name: '' },
                    },
                  },
                })
              }
            />
          )}
        </Stack>
      );

    case 'splunk-hec':
      return (
        <Stack gap="sm">
          <TextInput
            label="Endpoint"
            description={ENDPOINT_DESCRIPTION}
            value={destination.endpoint}
            onChange={event =>
              onChange({ endpoint: event.currentTarget.value })
            }
          />
          <SecretRefField
            label="Token secret"
            secrets={secrets}
            value={destination.token}
            onChange={token =>
              onChange({
                token: token ?? { secretRef: { kind: 'env', name: '' } },
              })
            }
          />
        </Stack>
      );

    case 's3':
      return (
        <Stack gap="sm">
          <Group grow align="flex-start">
            <TextInput
              label="Region"
              value={destination.region}
              onChange={event =>
                onChange({ region: event.currentTarget.value })
              }
            />
            <TextInput
              label="Bucket"
              value={destination.bucket}
              onChange={event =>
                onChange({ bucket: event.currentTarget.value })
              }
            />
          </Group>
          <Group grow align="flex-start">
            <TextInput
              label="Prefix"
              description="No leading or trailing slash."
              value={destination.prefix}
              onChange={event =>
                onChange({ prefix: event.currentTarget.value })
              }
            />
            <TextInput
              label="Custom endpoint"
              description="Optional. Leave empty for the provider default."
              value={destination.endpoint ?? ''}
              onChange={event =>
                onChange({
                  endpoint:
                    event.currentTarget.value === ''
                      ? undefined
                      : event.currentTarget.value,
                })
              }
            />
          </Group>
        </Stack>
      );

    case 'file':
      return (
        <Select
          label="File format"
          description="Written under the agent's destination file root. A file sink is not a network queue."
          data={['json', 'proto']}
          value={destination.format}
          allowDeselect={false}
          onChange={value => value != null && onChange({ format: value })}
        />
      );

    default:
      return null;
  }
}
