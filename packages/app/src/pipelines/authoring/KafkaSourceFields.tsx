import { Checkbox, Group, Select, Stack, TextInput } from '@mantine/core';

import type { PipelineSecret, PipelineSource } from '@/pipelines/types';

import KafkaTlsFields from './KafkaTlsFields';
import SecretRefField from './SecretRefField';
import { sourceRecord, sourceSecret, sourceText } from './sourceFieldValues';
import StringListField from './StringListField';

type Props = {
  source: PipelineSource;
  secrets: PipelineSecret[];
  onChange: (patch: Record<string, unknown>) => void;
};

const emptyReference = { secretRef: { kind: 'env', name: '' } };

export default function KafkaSourceFields({
  source,
  secrets,
  onChange,
}: Props) {
  const sasl = sourceRecord(source.sasl);
  return (
    <Stack gap="sm">
      <StringListField
        label="Broker"
        description="host:port of each bootstrap broker."
        values={Array.isArray(source.brokers) ? source.brokers.map(String) : []}
        onChange={brokers => onChange({ brokers })}
      />
      <TextInput
        label="Topic"
        value={sourceText(source, 'topic')}
        onChange={event => onChange({ topic: event.currentTarget.value })}
      />
      <Select
        label="Message format"
        description="Choose UTF-8 text to preserve JSON bodies for parsing."
        data={[
          { value: 'otlp_proto', label: 'OTLP Protobuf' },
          { value: 'otlp_json', label: 'OTLP JSON' },
          { value: 'raw', label: 'Raw bytes' },
          { value: 'text', label: 'UTF-8 text' },
        ]}
        value={sourceText(source, 'encoding', 'otlp_proto')}
        allowDeselect={false}
        onChange={encoding => encoding != null && onChange({ encoding })}
      />
      <Select
        label="Initial position"
        description="Saved consumer offsets take precedence."
        data={[
          { value: 'latest', label: 'New messages' },
          { value: 'earliest', label: 'Start of topic' },
        ]}
        value={sourceText(source, 'initialOffset', 'latest')}
        allowDeselect={false}
        onChange={initialOffset =>
          initialOffset != null && onChange({ initialOffset })
        }
      />
      <KafkaTlsFields
        value={source.tls}
        secrets={secrets}
        onChange={tls => onChange({ tls })}
      />
      <Checkbox
        label="Authenticate with SASL"
        checked={source.sasl != null}
        onChange={event =>
          onChange({
            sasl: event.currentTarget.checked
              ? {
                  mechanism: 'scram_sha_512',
                  username: '',
                  password: emptyReference,
                }
              : undefined,
          })
        }
      />
      {source.sasl != null && (
        <Group grow align="flex-start">
          <Select
            label="SASL mechanism"
            data={['plain', 'scram_sha_256', 'scram_sha_512']}
            value={sourceText(sasl, 'mechanism', 'scram_sha_512')}
            allowDeselect={false}
            onChange={mechanism =>
              mechanism != null && onChange({ sasl: { ...sasl, mechanism } })
            }
          />
          <TextInput
            label="SASL username"
            value={sourceText(sasl, 'username')}
            onChange={event =>
              onChange({
                sasl: { ...sasl, username: event.currentTarget.value },
              })
            }
          />
          <SecretRefField
            label="SASL password secret"
            secrets={secrets}
            value={sourceSecret(sasl.password)}
            onChange={password =>
              onChange({
                sasl: { ...sasl, password: password ?? emptyReference },
              })
            }
          />
        </Group>
      )}
    </Stack>
  );
}
