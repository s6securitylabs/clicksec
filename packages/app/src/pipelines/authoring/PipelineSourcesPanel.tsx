import { memo, useState } from 'react';
import { SOURCE_PLATFORM_CONSTRAINTS } from '@hyperdx/common-utils/dist/clicksec/pipelineStructure';
import { Button, Card, Group, Select, Stack, Text } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';

import {
  addSource,
  type ApplyEdit,
  changeSourceKind,
  isSourceKind,
  moveSource,
  removeSource,
  SOURCE_KINDS,
  updateSource,
} from '@/pipelines/definitionEdits';
import type {
  PipelineSecret,
  PipelineSource,
  PipelineSourceKind,
} from '@/pipelines/types';

import EntryNameField from './EntryNameField';
import ListRowControls from './ListRowControls';
import SourceFields from './SourceFields';
import SourceRuntimeSupportNotice from './SourceRuntimeSupportNotice';
import { useRowIds } from './useRowIds';

type Props = {
  sources: PipelineSource[];
  secrets: PipelineSecret[];
  maxSources?: number;
  applyEdit: ApplyEdit;
};

/**
 * The runtime prerequisite for a source kind, if it has one. Looked up by
 * value rather than by asserting the key into the constraint map's type.
 */
const platformConstraint = (kind: string): string | null =>
  Object.entries(SOURCE_PLATFORM_CONSTRAINTS).find(
    ([constrainedKind]) => constrainedKind === kind,
  )?.[1] ?? null;

function PipelineSourcesPanel({
  sources,
  secrets,
  maxSources = 8,
  applyEdit,
}: Props) {
  const [kindToAdd, setKindToAdd] = useState<PipelineSourceKind>('otlp');
  const rowIds = useRowIds(sources.length);

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-labelledby="pipeline-sources-title"
    >
      <Group justify="space-between" align="flex-end" mb="sm" wrap="wrap">
        <div>
          <Text component="h3" id="pipeline-sources-title" fw={600}>
            Sources
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Each source becomes one receiver in the compiled Collector graph.
          </Text>
        </div>
        <Group gap="xs" align="flex-end">
          <Select
            size="xs"
            label="Source kind to add"
            data={[...SOURCE_KINDS]}
            value={kindToAdd}
            allowDeselect={false}
            onChange={value => isSourceKind(value) && setKindToAdd(value)}
          />
          <Button
            variant="secondary"
            size="xs"
            leftSection={<IconPlus size={14} />}
            disabled={sources.length >= maxSources}
            onClick={() => applyEdit(current => addSource(current, kindToAdd))}
          >
            Add source
          </Button>
        </Group>
      </Group>

      <Stack
        component="ul"
        gap="sm"
        m={0}
        p={0}
        style={{ listStyle: 'none' }}
        aria-label="Pipeline sources"
      >
        {sources.map((source, index) => {
          const constraint = platformConstraint(source.kind);
          return (
            <Card component="li" key={rowIds[index]} withBorder padding="sm">
              <Stack gap="sm">
                <Group justify="space-between" align="flex-end" wrap="nowrap">
                  <Group grow align="flex-end" style={{ flex: 1, minWidth: 0 }}>
                    <EntryNameField
                      label="Source name"
                      noun="source"
                      value={source.name}
                      siblingNames={sources
                        .filter((_, position) => position !== index)
                        .map(entry => entry.name)}
                      onCommit={name =>
                        applyEdit(current =>
                          updateSource(current, index, { name }),
                        )
                      }
                    />
                    <Select
                      label="Source kind"
                      data={[...SOURCE_KINDS]}
                      value={source.kind}
                      allowDeselect={false}
                      onChange={value =>
                        isSourceKind(value) &&
                        applyEdit(current =>
                          changeSourceKind(current, index, value),
                        )
                      }
                    />
                  </Group>
                  <ListRowControls
                    noun="source"
                    index={index}
                    count={sources.length}
                    removeDisabled={sources.length <= 1}
                    onMove={offset =>
                      applyEdit(current => moveSource(current, index, offset))
                    }
                    onRemove={() =>
                      applyEdit(current => removeSource(current, index))
                    }
                  />
                </Group>

                <SourceFields
                  source={source}
                  secrets={secrets}
                  onChange={patch =>
                    applyEdit(current => updateSource(current, index, patch))
                  }
                />

                {/* Component presence is not runtime support (C04/FLEET-04):
                    say so where the operator selects the kind. */}
                <SourceRuntimeSupportNotice
                  source={source}
                  prerequisite={constraint}
                />
              </Stack>
            </Card>
          );
        })}
      </Stack>
    </Card>
  );
}

// Memoised so a keystroke elsewhere in the definition does not re-render
// every typed source field.
export default memo(PipelineSourcesPanel);
