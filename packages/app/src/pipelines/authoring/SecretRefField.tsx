import { Select, Text } from '@mantine/core';

import type {
  PipelineSecret,
  PipelineSecretReference,
} from '@/pipelines/types';

type Props = {
  label: string;
  secrets: PipelineSecret[];
  value?: PipelineSecretReference;
  /** Undefined clears an optional reference; required fields omit onClear. */
  clearable?: boolean;
  onChange: (value: PipelineSecretReference | undefined) => void;
};

/**
 * Chooses a managed secret by reference name only.
 *
 * The secret value never enters this component, the definition, the rendered
 * config or any evidence artefact: the compiler emits `${env:NAME}` and the
 * runtime resolves it. The team's secret list carries names and key
 * fingerprints, so there is nothing here that could leak a value.
 */
export default function SecretRefField({
  label,
  secrets,
  value,
  clearable = false,
  onChange,
}: Props) {
  const names = secrets.map(secret => secret.name);
  const selected = value?.secretRef.name ?? null;
  const missing =
    selected != null && selected !== '' && !names.includes(selected);

  return (
    <div>
      <Select
        label={label}
        description="Managed secret reference. The value is never sent to or shown in the browser."
        data={missing ? [...names, selected] : names}
        value={selected === '' ? null : selected}
        placeholder={
          names.length === 0 ? 'No managed secrets yet' : 'Select a secret'
        }
        clearable={clearable}
        searchable
        nothingFoundMessage="No managed secret matches"
        error={missing ? 'This managed secret does not exist' : undefined}
        onChange={name =>
          onChange(
            name == null || name === ''
              ? undefined
              : { secretRef: { kind: 'env', name } },
          )
        }
      />
      {missing && (
        <Text size="xs" variant="danger" mt={4}>
          Create a managed secret named “{selected}”, or select an existing one.
          Preview and delivery fail until the reference resolves.
        </Text>
      )}
    </div>
  );
}
