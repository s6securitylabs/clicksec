import { Checkbox, Stack, Text } from '@mantine/core';

import type { PipelineSecret } from '@/pipelines/types';

import SecretRefField from './SecretRefField';
import { sourceRecord, sourceSecret } from './sourceFieldValues';

type Props = {
  value: unknown;
  secrets: PipelineSecret[];
  onChange: (tls: Record<string, unknown> | undefined) => void;
};

const emptyReference = { secretRef: { kind: 'env', name: '' } };

export default function KafkaTlsFields({ value, secrets, onChange }: Props) {
  const tls = sourceRecord(value);
  const client = sourceRecord(tls.client);
  return (
    <Stack gap="sm">
      <Checkbox
        label="Use TLS"
        description="Verify the broker hostname and certificate chain."
        checked={value != null}
        onChange={event =>
          onChange(event.currentTarget.checked ? {} : undefined)
        }
      />
      {value != null && (
        <>
          <SecretRefField
            label="Broker CA secret"
            secrets={secrets}
            value={sourceSecret(tls.ca)}
            clearable
            onChange={ca => onChange({ ...tls, ca })}
          />
          <Text size="xs" c="dimmed">
            Leave the CA unset to use the agent’s system trust store.
          </Text>
          <Checkbox
            label="Present a client certificate"
            checked={tls.client != null}
            onChange={event =>
              onChange({
                ...tls,
                client: event.currentTarget.checked
                  ? { certificate: emptyReference, key: emptyReference }
                  : undefined,
              })
            }
          />
          {tls.client != null && (
            <>
              <SecretRefField
                label="Client certificate secret"
                secrets={secrets}
                value={sourceSecret(client.certificate)}
                onChange={certificate =>
                  onChange({
                    ...tls,
                    client: {
                      ...client,
                      certificate: certificate ?? emptyReference,
                    },
                  })
                }
              />
              <SecretRefField
                label="Client key secret"
                secrets={secrets}
                value={sourceSecret(client.key)}
                onChange={key =>
                  onChange({
                    ...tls,
                    client: { ...client, key: key ?? emptyReference },
                  })
                }
              />
            </>
          )}
        </>
      )}
    </Stack>
  );
}
