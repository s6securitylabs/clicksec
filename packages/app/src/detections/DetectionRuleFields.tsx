import {
  ALERT_INTERVAL_TO_MINUTES,
  AlertThresholdType,
  isRangeThresholdType,
} from '@hyperdx/common-utils/dist/types';
import {
  Group,
  NumberInput,
  Select,
  Stack,
  Textarea,
  TextInput,
} from '@mantine/core';

import type { DetectionCatalog, DetectionDefinition } from '@/detections/api';
const thresholds = Object.values(AlertThresholdType);
export function DetectionRuleFields({
  draft,
  catalog,
  change,
}: {
  draft: DetectionDefinition;
  catalog?: DetectionCatalog;
  change: (values: Partial<DetectionDefinition>) => void;
}) {
  return (
    <Stack gap="sm">
      <Group grow>
        <Select
          label="Evaluation interval"
          value={draft.interval}
          data={Object.keys(ALERT_INTERVAL_TO_MINUTES)}
          onChange={interval => {
            if (interval && interval in ALERT_INTERVAL_TO_MINUTES)
              change({ interval: DetectionInterval(interval) });
          }}
        />
        <Select
          label="Threshold comparison"
          value={draft.thresholdType}
          data={thresholds}
          onChange={type => {
            const found = thresholds.find(value => value === type);
            if (found) change({ thresholdType: found });
          }}
        />
        <NumberInput
          label="Threshold"
          value={draft.threshold}
          onChange={value => change({ threshold: Number(value) })}
        />
        {isRangeThresholdType(draft.thresholdType) && (
          <NumberInput
            label="Upper threshold"
            value={draft.thresholdMax ?? ''}
            onChange={value => change({ thresholdMax: Number(value) })}
          />
        )}
        <NumberInput
          label="Consecutive windows"
          value={draft.numConsecutiveWindows ?? 1}
          min={1}
          max={200}
          onChange={value => change({ numConsecutiveWindows: Number(value) })}
        />
      </Group>
      {!draft.correlation && (
        <TextInput
          label="Group by expression (optional)"
          value={draft.groupBy ?? ''}
          onChange={event =>
            change({ groupBy: event.currentTarget.value || null })
          }
        />
      )}
      <Select
        label="Notification destination"
        value={draft.channel.type === 'webhook' ? draft.channel.webhookId : ''}
        data={[
          { value: '', label: 'No notification destination' },
          ...(catalog?.webhooks ?? []).map(webhook => ({
            value: webhook._id,
            label: `${webhook.name} (${webhook.service})`,
          })),
        ]}
        onChange={id =>
          change({
            channel: id ? { type: 'webhook', webhookId: id } : { type: null },
          })
        }
      />
      <Textarea
        label="Response note"
        value={draft.note ?? ''}
        maxLength={4096}
        onChange={event => change({ note: event.currentTarget.value })}
      />
    </Stack>
  );
}

function DetectionInterval(value: string): DetectionDefinition['interval'] {
  switch (value) {
    case '5m':
    case '15m':
    case '30m':
    case '1h':
    case '6h':
    case '12h':
    case '1d':
      return value;
    default:
      return '1m';
  }
}
