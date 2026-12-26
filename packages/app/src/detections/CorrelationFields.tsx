import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import {
  NumberInput,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';

export function CorrelationFields({
  value,
  onChange,
}: {
  value?: DetectionCorrelation | null;
  onChange: (value: DetectionCorrelation | null) => void;
}) {
  return (
    <Stack gap="sm">
      <Select
        label="Detection shape"
        value={value?.shape ?? 'count'}
        data={[
          { value: 'count', label: 'Event count' },
          { value: 'ordered-pair.v1', label: 'Ordered pair on one entity' },
          {
            value: 'same-entity-window.v1',
            label: 'Co-occurrence on one entity',
          },
        ]}
        onChange={shape => {
          if (shape === 'count') onChange(null);
          if (shape === 'ordered-pair.v1' || shape === 'same-entity-window.v1')
            onChange({
              shape,
              withinMinutes: value?.withinMinutes ?? 5,
              entityExpression: value?.entityExpression ?? '',
              secondWhere: value?.secondWhere ?? '',
              secondWhereLanguage: value?.secondWhereLanguage ?? 'sql',
            });
        }}
      />
      {value && (
        <>
          <TextInput
            label="Entity expression"
            value={value.entityExpression}
            onChange={event =>
              onChange({
                ...value,
                entityExpression: event.currentTarget.value,
              })
            }
            placeholder="LogAttributes['user.id']"
          />
          <NumberInput
            label="Correlation interval (minutes)"
            min={1}
            max={60}
            value={value.withinMinutes}
            onChange={minutes =>
              onChange({ ...value, withinMinutes: Number(minutes) })
            }
          />
          <Select
            label="Second-stage language"
            value={value.secondWhereLanguage}
            data={['sql', 'lucene']}
            onChange={language =>
              onChange({
                ...value,
                secondWhereLanguage: language === 'lucene' ? 'lucene' : 'sql',
              })
            }
          />
          <Textarea
            label="Second-stage predicate"
            value={value.secondWhere}
            onChange={event =>
              onChange({ ...value, secondWhere: event.currentTarget.value })
            }
          />
          <Text size="xs" c="dimmed">
            Each matching second event contributes once. Ordered pairs require a
            strictly earlier, distinct first event; equal timestamps do not
            establish order.
          </Text>
        </>
      )}
      <Text size="xs" c="dimmed">
        Correlation uses one unsampled log or trace source, at most 5,000
        events, 1,000 entities and a 1–60 minute interval. Unknown identities,
        conflicts and overflows are refused. Closed windows are not replayed
        when late events arrive; events present at evaluation use their stored
        event time.
      </Text>
    </Stack>
  );
}
