import {
  type PipelineRoute,
  PipelineRouteSchema,
} from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';
import {
  Checkbox,
  Group,
  Select,
  Stack,
  TagsInput,
  TextInput,
} from '@mantine/core';

import { type ApplyEdit, updateRoute } from '@/pipelines/definitionEdits';

type Props = { route: PipelineRoute; index: number; applyEdit: ApplyEdit };
export default function RouteConditionFields({
  route,
  index,
  applyEdit,
}: Props) {
  const patch = (next: Partial<PipelineRoute>) =>
    applyEdit(current => updateRoute(current, index, next));
  const result = PipelineRouteSchema.safeParse(route);
  const error = (field: string) =>
    result.success
      ? undefined
      : result.error.issues.find(issue => issue.path.join('.') === field)
          ?.message;
  return (
    <Stack gap="xs" mt="xs">
      <Group>
        <Checkbox
          label="Match condition"
          checked={route.when != null}
          onChange={event =>
            patch({
              when: event.currentTarget.checked
                ? { scope: 'record', attribute: '', values: [] }
                : undefined,
            })
          }
        />
        <Checkbox
          label="Continue after match"
          checked={route.continueMatching !== false}
          onChange={event =>
            patch({ continueMatching: event.currentTarget.checked })
          }
        />
      </Group>
      {route.when != null && (
        <Group grow align="flex-start" wrap="wrap">
          <Select
            label="Condition scope"
            data={[
              { value: 'record', label: 'Log attributes' },
              { value: 'resource', label: 'Resource attributes' },
            ]}
            allowDeselect={false}
            value={route.when.scope}
            onChange={scope =>
              scope != null &&
              patch({
                when: { ...route.when!, scope: scope as 'record' | 'resource' },
              })
            }
          />
          <TextInput
            label="Condition attribute"
            value={route.when.attribute}
            error={error('when.attribute')}
            onChange={event =>
              patch({
                when: { ...route.when!, attribute: event.currentTarget.value },
              })
            }
          />
          <TagsInput
            label="Matching values"
            description="Exact string equality; missing attributes do not match"
            value={route.when.values}
            error={error('when.values')}
            onChange={values => patch({ when: { ...route.when!, values } })}
          />
        </Group>
      )}
    </Stack>
  );
}
