import { memo } from 'react';
import type { PipelineRoute } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';
import { Button, Card, Group, Select, Stack, Text } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';

import {
  addRoute,
  type ApplyEdit,
  moveRoute,
  removeRoute,
  updateRoute,
} from '@/pipelines/definitionEdits';
import type {
  PipelineDestination,
  PipelineLegacyDestination,
  PipelineSource,
} from '@/pipelines/types';

import ListRowControls from './ListRowControls';
import RouteConditionFields from './RouteConditionFields';
import { useRowIds } from './useRowIds';

type Props = {
  routes: PipelineRoute[];
  sources: PipelineSource[];
  destinations: Array<PipelineDestination | PipelineLegacyDestination>;
  maxRoutes?: number;
  applyEdit: ApplyEdit;
};

function PipelineRoutesPanel({
  routes,
  sources,
  destinations,
  maxRoutes = 8,
  applyEdit,
}: Props) {
  const rowIds = useRowIds(routes.length);
  const sourceNames = sources.map(source => source.name);
  const destinationNames = destinations.map(destination => destination.name);

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      aria-labelledby="pipeline-routes-title"
    >
      <Group justify="space-between" align="flex-end" mb="sm" wrap="wrap">
        <div>
          <Text component="h3" id="pipeline-routes-title" fw={600}>
            Routes
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            Routes run top to bottom on original log attributes, before
            processors. Each matching destination receives one copy. A matching
            stop rule ends evaluation; no match delivers nothing. Independent
            sources retain their own routes. Disabled destinations receive
            nothing.
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            OTLP source names share one receiver and cannot isolate senders. Use
            one OTLP source name, or give every active OTLP name the same
            enabled destination rules, even across signals. Each OTLP signal can
            belong to only one enabled managed pipeline for the selected role.
          </Text>
        </div>
        <Button
          variant="secondary"
          size="xs"
          leftSection={<IconPlus size={14} />}
          disabled={
            routes.length >= maxRoutes ||
            sourceNames.length === 0 ||
            destinationNames.length === 0
          }
          onClick={() =>
            applyEdit(current =>
              addRoute(current, {
                from: sourceNames[0],
                to: destinationNames[0],
              }),
            )
          }
        >
          Add route
        </Button>
      </Group>

      <Stack
        component="ul"
        gap="xs"
        m={0}
        p={0}
        style={{ listStyle: 'none' }}
        aria-label="Pipeline routes"
      >
        {routes.map((route, index) => (
          <Card component="li" key={rowIds[index]} withBorder padding="xs">
            <Group align="flex-end" wrap="nowrap">
              <Group grow align="flex-end" style={{ flex: 1, minWidth: 0 }}>
                <Select
                  label="Route source"
                  data={sourceNames}
                  value={route.from}
                  allowDeselect={false}
                  // A route may legitimately point at a name that no longer
                  // exists after a rename elsewhere; keep it visible and let
                  // the diagnostics explain it rather than silently resetting.
                  error={
                    sourceNames.includes(route.from)
                      ? undefined
                      : 'Unknown source'
                  }
                  onChange={value =>
                    value != null &&
                    applyEdit(current =>
                      updateRoute(current, index, { from: value }),
                    )
                  }
                />
                <Select
                  label="Route destination"
                  data={destinationNames}
                  value={route.to}
                  allowDeselect={false}
                  error={
                    destinationNames.includes(route.to)
                      ? undefined
                      : 'Unknown destination'
                  }
                  onChange={value =>
                    value != null &&
                    applyEdit(current =>
                      updateRoute(current, index, { to: value }),
                    )
                  }
                />
              </Group>
              <ListRowControls
                noun="route"
                index={index}
                count={routes.length}
                removeDisabled={routes.length <= 1}
                onMove={offset =>
                  applyEdit(current => moveRoute(current, index, offset))
                }
                onRemove={() =>
                  applyEdit(current => removeRoute(current, index))
                }
              />
            </Group>
            <RouteConditionFields
              route={route}
              index={index}
              applyEdit={applyEdit}
            />
          </Card>
        ))}
      </Stack>
    </Card>
  );
}

export default memo(PipelineRoutesPanel);
