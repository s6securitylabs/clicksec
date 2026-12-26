import { memo, useMemo, useState } from 'react';
import {
  FIXED_PROCESSOR_PRESETS,
  isParameterisedProcessorPreset,
  PARAMETERISED_PROCESSOR_PRESETS,
} from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';
import { SELECTED_SECURITY_MAPPINGS } from '@hyperdx/common-utils/dist/clicksec/sourceSupport';
import { Badge, Button, Card, Group, Select, Stack, Text } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';

import {
  addProcessor,
  type ApplyEdit,
  moveProcessor,
  removeProcessor,
} from '@/pipelines/definitionEdits';
import type { PipelineProcessorShape } from '@/pipelines/types';

import ListRowControls from './ListRowControls';
import ProcessorFields from './ProcessorFields';
import { useRowIds } from './useRowIds';

/** The server's typed processor catalogue, shared through common-utils. */
const PROCESSOR_PRESETS = [
  ...FIXED_PROCESSOR_PRESETS,
  ...PARAMETERISED_PROCESSOR_PRESETS,
] as const;

const PRESET_DESCRIPTION: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(SELECTED_SECURITY_MAPPINGS).map(([key, value]) => [
      key,
      value.description,
    ]),
  ),
  'batch-memory':
    'Runs the memory limiter first and batching last, wherever it sits in this list. Bounds agent memory and export size.',
  'semconv/syslog':
    'Adds OpenTelemetry semantic-convention attributes derived from the syslog record. Raw body is preserved.',
  'ecs/base-v1':
    'Adds Elastic Common Schema base fields alongside the existing attributes. Additive only.',
  'parse/json-v1':
    'Parses a JSON object into additive attributes and preserves the raw body. Malformed JSON remains visible with parser.status=unparsed.',
  'parse/auth-json-v1':
    'Parses JSON authentication events declared by event_type=authentication; maps user, source_ip, action and outcome.',
  'parse/network-json-v1':
    'Parses JSON network events declared by event_type=network; maps source/destination IP and port, and transport.',
  'ocsf/auth-json-v1':
    'Adds OCSF 1.8.0 Authentication for declared authentication logon/logoff JSON with user, destination_ip, product_name and product_vendor. Other records stay unclassified.',
  'ocsf/network-json-v1':
    'Adds OCSF 1.8.0 Network Activity for declared network JSON with a supported action, source_ip, destination_ip, product_name and product_vendor. Other records stay unclassified.',
  'filter/drop':
    'Drops log records whose attribute exactly matches one of the listed values.',
  'sample/probabilistic':
    'Keeps a deterministic share of log records, keyed by an attribute value.',
  'redact/sensitive':
    'Masks named attributes and recognised sensitive values with ****.',
  'enrich/static':
    'Adds constant attributes, such as site or environment, to every record.',
};

type Props = {
  processors: PipelineProcessorShape[];
  maxProcessors?: number;
  applyEdit: ApplyEdit;
};

function PipelineProcessorsPanel({
  processors,
  maxProcessors = 8,
  applyEdit,
}: Props) {
  const used = processors.map(processor => processor.preset);
  // Fixed presets are idempotent; parameterised processors may repeat.
  const available = useMemo<string[]>(
    () =>
      PROCESSOR_PRESETS.filter(
        preset =>
          isParameterisedProcessorPreset(preset) || !used.includes(preset),
      ),
    [used],
  );
  const rowIds = useRowIds(processors.length);
  const [presetToAdd, setPresetToAdd] = useState<string | null>(null);
  const selected =
    presetToAdd != null && available.includes(presetToAdd)
      ? presetToAdd
      : (available[0] ?? null);

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-labelledby="pipeline-processors-title"
    >
      <Group justify="space-between" align="flex-end" mb="sm" wrap="wrap">
        <div>
          <Text component="h3" id="pipeline-processors-title" fw={600}>
            Processors
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Applied top to bottom. Normalization is additive and preserves raw
            content; filters, sampling and redaction change what is delivered.
          </Text>
        </div>
        <Group gap="xs" align="flex-end">
          <Select
            size="xs"
            label="Processor preset to add"
            data={[...available]}
            value={selected}
            placeholder="All presets added"
            disabled={available.length === 0}
            allowDeselect={false}
            onChange={setPresetToAdd}
          />
          <Button
            variant="secondary"
            size="xs"
            leftSection={<IconPlus size={14} />}
            disabled={selected == null || processors.length >= maxProcessors}
            onClick={() =>
              selected != null &&
              applyEdit(current => addProcessor(current, selected))
            }
          >
            Add processor
          </Button>
        </Group>
      </Group>

      {processors.length === 0 ? (
        <Text size="sm" c="var(--color-text-muted)">
          No processors. Events are forwarded unmodified.
        </Text>
      ) : (
        <Stack
          component="ul"
          gap="xs"
          m={0}
          p={0}
          style={{ listStyle: 'none' }}
          aria-label="Pipeline processors"
        >
          {processors.map((processor, index) => (
            <Card component="li" key={rowIds[index]} withBorder padding="xs">
              <Group justify="space-between" align="flex-start" wrap="nowrap">
                <Stack gap={2} style={{ minWidth: 0 }}>
                  <Group gap="xs">
                    <Badge size="xs" variant="default">
                      {index + 1}
                    </Badge>
                    <Text
                      size="sm"
                      fw={600}
                      style={{ overflowWrap: 'anywhere' }}
                    >
                      {processor.preset}
                    </Text>
                  </Group>
                  <Text size="xs" c="var(--color-text-muted)">
                    {PRESET_DESCRIPTION[processor.preset] ??
                      'Preset defined by a newer server; preserved unchanged.'}
                  </Text>
                </Stack>
                <ListRowControls
                  noun="processor"
                  index={index}
                  count={processors.length}
                  onMove={offset =>
                    applyEdit(current => moveProcessor(current, index, offset))
                  }
                  onRemove={() =>
                    applyEdit(current => removeProcessor(current, index))
                  }
                />
              </Group>
              {isParameterisedProcessorPreset(processor.preset) && (
                <Stack mt="xs">
                  <ProcessorFields
                    processor={processor}
                    index={index}
                    applyEdit={applyEdit}
                  />
                </Stack>
              )}
            </Card>
          ))}
        </Stack>
      )}
    </Card>
  );
}

export default memo(PipelineProcessorsPanel);
