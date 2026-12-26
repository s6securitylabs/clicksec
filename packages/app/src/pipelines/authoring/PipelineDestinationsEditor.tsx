import { memo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Group,
  Select,
  Stack,
  Switch,
  Text,
} from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';

import {
  addDestination,
  type ApplyEdit,
  changeDestinationKind,
  convertLegacyDestination,
  isDestinationKind,
  isTypedDestination,
  removeDestination,
  selectableDestinationKinds,
  updateDestination,
} from '@/pipelines/definitionEdits';
import type {
  PipelineDestination,
  PipelineDestinationKind,
  PipelineLegacyDestination,
  PipelineSecret,
  PipelineSignal,
} from '@/pipelines/types';

import DestinationFields from './DestinationFields';
import EntryNameField from './EntryNameField';
import ListRowControls from './ListRowControls';

type Props = {
  destinations: Array<PipelineDestination | PipelineLegacyDestination>;
  secrets: PipelineSecret[];
  maxDestinations?: number;
  applyEdit: ApplyEdit;
};

const SIGNALS: PipelineSignal[] = ['logs', 'metrics', 'traces'];

/**
 * Typed destination authoring, replacing the read-only capability table and
 * the disabled legacy selector described by FIN-02.
 *
 * There is deliberately no reorder control. The server canonicalises
 * destination order by destinationId on every parse, and destinations are
 * parallel fanout rather than a chain, so array position carries no delivery
 * meaning. Shipping a control that silently does nothing would be worse than
 * omitting it.
 */
function PipelineDestinationsEditor({
  destinations,
  secrets,
  maxDestinations = 8,
  applyEdit,
}: Props) {
  const [kindToAdd, setKindToAdd] =
    useState<PipelineDestinationKind>('clickhouse');

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-labelledby="pipeline-destinations-title"
    >
      <Group justify="space-between" align="flex-end" mb="sm" wrap="wrap">
        <div>
          <Text component="h3" id="pipeline-destinations-title" fw={600}>
            Destinations
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Destinations receive routed signals independently. Order is
            canonical and carries no delivery meaning.
          </Text>
        </div>
        <Group gap="xs" align="flex-end">
          <Select
            size="xs"
            label="Destination kind to add"
            data={selectableDestinationKinds()}
            value={kindToAdd}
            allowDeselect={false}
            onChange={value => isDestinationKind(value) && setKindToAdd(value)}
          />
          <Button
            variant="secondary"
            size="xs"
            leftSection={<IconPlus size={14} />}
            disabled={destinations.length >= maxDestinations}
            onClick={() =>
              applyEdit(current => addDestination(current, kindToAdd))
            }
          >
            Add destination
          </Button>
        </Group>
      </Group>

      <Stack
        component="ul"
        gap="sm"
        m={0}
        p={0}
        style={{ listStyle: 'none' }}
        aria-label="Pipeline destinations"
      >
        {destinations.map((destination, index) => {
          if (!isTypedDestination(destination)) {
            return (
              <Card
                component="li"
                key={`legacy:${destination.name}`}
                withBorder
                padding="sm"
              >
                <Stack gap="xs">
                  <Text size="sm" fw={600}>
                    {destination.name}
                  </Text>
                  <Alert variant="info" title="Legacy destination">
                    “{destination.kind}” predates typed destinations and has no
                    stable delivery identity yet. Converting produces exactly
                    the shape the server migrates to, after which endpoint,
                    signals and secret references become editable.
                  </Alert>
                  <Group>
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() =>
                        applyEdit(current =>
                          convertLegacyDestination(current, index),
                        )
                      }
                    >
                      Convert to typed destination
                    </Button>
                  </Group>
                </Stack>
              </Card>
            );
          }

          return (
            <Card
              component="li"
              key={destination.destinationId}
              withBorder
              padding="sm"
            >
              <Stack gap="sm">
                <Group justify="space-between" align="flex-end" wrap="nowrap">
                  <Group grow align="flex-end" style={{ flex: 1, minWidth: 0 }}>
                    <EntryNameField
                      label="Destination name"
                      noun="destination"
                      value={destination.name}
                      siblingNames={destinations
                        .filter((_, position) => position !== index)
                        .map(entry => entry.name)}
                      onCommit={name =>
                        applyEdit(current =>
                          updateDestination(current, index, { name }),
                        )
                      }
                    />
                    <Select
                      label="Destination kind"
                      data={selectableDestinationKinds(destination.kind)}
                      value={destination.kind}
                      allowDeselect={false}
                      onChange={value =>
                        isDestinationKind(value) &&
                        applyEdit(current =>
                          changeDestinationKind(current, index, value),
                        )
                      }
                    />
                  </Group>
                  <ListRowControls
                    noun="destination"
                    index={index}
                    count={destinations.length}
                    removeDisabled={destinations.length <= 1}
                    onRemove={() =>
                      applyEdit(current => removeDestination(current, index))
                    }
                  />
                </Group>

                <Group align="flex-start" gap="xl" wrap="wrap">
                  <Checkbox.Group
                    label="Signals"
                    description="Which signals this destination admits."
                    value={destination.signals}
                    onChange={signals =>
                      applyEdit(current =>
                        updateDestination(current, index, { signals }),
                      )
                    }
                  >
                    <Group gap="sm" mt={4}>
                      {SIGNALS.map(signal => (
                        <Checkbox key={signal} value={signal} label={signal} />
                      ))}
                    </Group>
                  </Checkbox.Group>
                  <Switch
                    label="Deliver to this destination"
                    checked={destination.enabled}
                    onChange={event =>
                      applyEdit(current =>
                        updateDestination(current, index, {
                          enabled: event.currentTarget.checked,
                        }),
                      )
                    }
                  />
                </Group>

                <DestinationFields
                  destination={destination}
                  secrets={secrets}
                  onChange={patch =>
                    applyEdit(current =>
                      updateDestination(current, index, patch),
                    )
                  }
                />
              </Stack>
            </Card>
          );
        })}
      </Stack>
    </Card>
  );
}

export default memo(PipelineDestinationsEditor);
