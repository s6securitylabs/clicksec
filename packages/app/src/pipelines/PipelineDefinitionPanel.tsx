import { type RefObject, useCallback, useEffect, useRef } from 'react';
import {
  Button,
  Card,
  Group,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from '@mantine/core';

import PipelineDestinationsEditor from './authoring/PipelineDestinationsEditor';
import PipelineProcessorsPanel from './authoring/PipelineProcessorsPanel';
import PipelineRoutesPanel from './authoring/PipelineRoutesPanel';
import PipelineSourcesPanel from './authoring/PipelineSourcesPanel';
import StructureDiagnostics from './authoring/StructureDiagnostics';
import type { ApplyEdit } from './definitionEdits';
import type {
  PipelineDefinition,
  PipelineSecret,
  PipelineTargetRole,
} from './types';

const NO_SECRETS: PipelineSecret[] = [];

type Props = {
  definition: PipelineDefinition;
  secrets?: PipelineSecret[];
  saving: boolean;
  nameInputRef?: RefObject<HTMLInputElement | null>;
  saveDisabled?: boolean;
  saveLabel?: string;
  onChange: (definition: PipelineDefinition) => void;
  onSave: () => void;
};

/**
 * Composes the typed authoring surface: pipeline envelope, then sources,
 * processors, routes and destinations, with the shared structural rules
 * rendered as inline diagnostics.
 */
export default function PipelineDefinitionPanel({
  definition,
  secrets = NO_SECRETS,
  saving,
  nameInputRef,
  saveDisabled = false,
  saveLabel = 'Save draft',
  onChange,
  onSave,
}: Props) {
  // The authoring panels are memoised on their own slice so a keystroke in the
  // pipeline name does not re-render every typed source and destination field.
  // They therefore receive an edit function rather than the definition, and
  // these refs guarantee the edit always runs against the freshest state even
  // when the panel that raised it did not re-render.
  const definitionRef = useRef(definition);
  const onChangeRef = useRef(onChange);
  // Kept current in an effect rather than during render: React forbids
  // mutating a ref while rendering. Effects flush before the next input is
  // dispatched, so an event handler always reads the committed definition.
  useEffect(() => {
    definitionRef.current = definition;
    onChangeRef.current = onChange;
  }, [definition, onChange]);
  const applyEdit = useCallback<ApplyEdit>(
    edit => onChangeRef.current(edit(definitionRef.current)),
    [],
  );

  return (
    <Stack gap="md">
      <Card
        component="section"
        withBorder
        padding="md"
        aria-labelledby="pipeline-definition-title"
      >
        <Group justify="space-between" align="flex-start" mb="md">
          <div>
            <Text component="h2" id="pipeline-definition-title" fw={600}>
              Pipeline definition
            </Text>
            <Text size="xs" c="var(--color-text-muted)">
              Typed fields are saved server-side and compiled only by ClickSec.
            </Text>
          </div>
          <Button
            variant="primary"
            size="xs"
            disabled={saveDisabled}
            loading={saving}
            onClick={onSave}
          >
            {saveLabel}
          </Button>
        </Group>
        <Stack gap="sm">
          <TextInput
            ref={nameInputRef}
            label="Pipeline name"
            value={definition.name}
            maxLength={128}
            onChange={event =>
              onChange({ ...definition, name: event.currentTarget.value })
            }
          />
          <Group grow align="flex-end">
            <Select
              label="Target role"
              data={['edge', 'gateway']}
              value={definition.target.role}
              allowDeselect={false}
              onChange={value =>
                value != null &&
                onChange({
                  ...definition,
                  target: { role: value as PipelineTargetRole },
                })
              }
            />
            <Switch
              label="Enabled for delivery"
              description="Save to apply these settings to matching Collectors. This build supports one OpenTelemetry Protocol (OTLP) log input on an edge Collector, forwarded through this installation's gateway."
              checked={definition.enabled}
              onChange={event =>
                onChange({
                  ...definition,
                  enabled: event.currentTarget.checked,
                })
              }
            />
          </Group>
        </Stack>
      </Card>

      <StructureDiagnostics definition={definition} secrets={secrets} />

      <PipelineSourcesPanel
        sources={definition.sources}
        secrets={secrets}
        applyEdit={applyEdit}
      />
      <PipelineProcessorsPanel
        processors={definition.processors}
        applyEdit={applyEdit}
      />
      <PipelineRoutesPanel
        routes={definition.routes}
        sources={definition.sources}
        destinations={definition.destinations}
        applyEdit={applyEdit}
      />
      <PipelineDestinationsEditor
        destinations={definition.destinations}
        secrets={secrets}
        applyEdit={applyEdit}
      />
    </Stack>
  );
}
