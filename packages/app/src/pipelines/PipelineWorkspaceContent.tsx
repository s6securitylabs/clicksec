import type { RefObject } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Fieldset,
  Group,
  SimpleGrid,
  Skeleton,
  Stack,
  Table,
  Text,
} from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';

import EmptyState from '@/components/EmptyState';

import PipelineDefinitionPanel from './PipelineDefinitionPanel';
import type {
  Pipeline,
  PipelineDefinition,
  PipelineSecret,
  PipelineUiError,
} from './types';
import { defaultPipelineDefinition } from './types';

type Props = {
  pipelines?: Pipeline[];
  secrets?: PipelineSecret[];
  selected: Pipeline | null;
  definition: PipelineDefinition | null;
  loading: boolean;
  error?: PipelineUiError;
  narrow: boolean;
  saving: boolean;
  definitionNameRef?: RefObject<HTMLInputElement | null>;
  saveDisabled?: boolean;
  saveLabel?: string;
  onRefresh: () => Promise<unknown>;
  /** A create is in flight; editing would target a draft about to be replaced. */
  creating?: boolean;
  onCreate: (definition: PipelineDefinition) => Promise<Pipeline>;
  onSelect: (id: string) => void;
  onDefinitionChange: (definition: PipelineDefinition) => void;
  onSave: () => Promise<void>;
};

const destinationSummary = (pipeline: Pipeline) =>
  pipeline.destinations.map(item => item.kind).join(', ');

export default function PipelineWorkspaceContent({
  pipelines,
  secrets,
  selected,
  definition,
  loading,
  error,
  narrow,
  saving,
  definitionNameRef,
  saveDisabled,
  saveLabel,
  onRefresh,
  creating = false,
  onCreate,
  onSelect,
  onDefinitionChange,
  onSave,
}: Props) {
  if (loading) {
    return (
      <Stack aria-label="Loading pipelines" gap="sm">
        <Skeleton height={88} />
        <Skeleton height={280} />
      </Stack>
    );
  }
  if (error?.status === 401 || error?.status === 403) {
    return (
      <EmptyState
        title="Authentication required"
        description="Sign in with an authorized team session to manage pipelines."
        variant="card"
      />
    );
  }
  if (error != null) {
    return (
      <Alert variant="danger" title="Pipelines unavailable" role="alert">
        <Stack gap="xs">
          <Text>{error.message}</Text>
          <Button variant="secondary" onClick={onRefresh}>
            Retry
          </Button>
        </Stack>
      </Alert>
    );
  }
  if (pipelines?.length === 0) {
    return (
      <EmptyState
        title="No pipelines yet"
        description="Create a typed draft, preview fixtures with the pinned Collector, then promote it between deployments."
        variant="card"
      >
        <Button
          variant="primary"
          leftSection={<IconPlus size={14} />}
          loading={creating}
          disabled={creating}
          onClick={() => onCreate(defaultPipelineDefinition())}
        >
          Create pipeline
        </Button>
      </EmptyState>
    );
  }
  return (
    <SimpleGrid cols={{ base: 1, lg: 3 }} spacing="md">
      <Card
        component="section"
        withBorder
        padding="md"
        aria-labelledby="pipeline-list-title"
      >
        <Text component="h2" id="pipeline-list-title" fw={600} mb="sm">
          Saved pipelines
        </Text>
        {narrow ? (
          <Stack
            component="ul"
            gap="xs"
            m={0}
            p={0}
            style={{ listStyle: 'none' }}
          >
            {pipelines?.map(item => (
              <Card
                component="li"
                key={item.id}
                withBorder
                padding="xs"
                data-selected={item.id === selected?.id}
              >
                <Group
                  align="flex-start"
                  gap="xs"
                  justify="space-between"
                  wrap="nowrap"
                >
                  <Stack gap={0} style={{ minWidth: 0 }}>
                    <Button
                      variant="secondary"
                      size="compact-sm"
                      onClick={() => onSelect(item.id)}
                    >
                      {item.name}
                    </Button>
                    <Text size="xs">Version {item.version}</Text>
                    <Text size="xs" style={{ overflowWrap: 'anywhere' }}>
                      Updated {item.updatedAt}
                    </Text>
                  </Stack>
                  <Badge style={{ flexShrink: 0 }}>
                    {item.enabled ? 'Enabled' : 'Draft'}
                  </Badge>
                </Group>
              </Card>
            ))}
          </Stack>
        ) : (
          <Table
            highlightOnHover
            style={{ tableLayout: 'fixed', width: '100%' }}
          >
            <Table.Thead>
              <Table.Tr>
                <Table.Th scope="col" w="40%">
                  Pipeline
                </Table.Th>
                <Table.Th scope="col" w="30%">
                  State
                </Table.Th>
                <Table.Th scope="col" w="30%">
                  Destination
                </Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {pipelines?.map(item => (
                <Table.Tr
                  key={item.id}
                  data-selected={item.id === selected?.id}
                >
                  <Table.Td style={{ overflowWrap: 'anywhere' }}>
                    <Button
                      variant="secondary"
                      size="compact-sm"
                      onClick={() => onSelect(item.id)}
                    >
                      {item.name}
                    </Button>
                    <Text size="xs">Version {item.version}</Text>
                    <Text size="xs">Updated {item.updatedAt}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge>{item.enabled ? 'Enabled' : 'Draft'}</Badge>
                  </Table.Td>
                  <Table.Td style={{ overflowWrap: 'anywhere' }}>
                    {destinationSummary(item)}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>
      <div style={{ gridColumn: narrow ? undefined : 'span 2' }}>
        {definition != null && (
          <Fieldset variant="unstyled" disabled={creating}>
            <PipelineDefinitionPanel
              definition={definition}
              secrets={secrets}
              saving={saving}
              nameInputRef={definitionNameRef}
              saveDisabled={saveDisabled}
              saveLabel={saveLabel}
              onChange={onDefinitionChange}
              onSave={onSave}
            />
          </Fieldset>
        )}
      </div>
    </SimpleGrid>
  );
}
