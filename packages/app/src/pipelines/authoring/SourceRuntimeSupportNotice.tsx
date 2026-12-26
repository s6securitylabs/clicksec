import {
  SOURCE_RUNTIME_STATUS_LABELS,
  sourceRuntimeSupport,
} from '@hyperdx/common-utils/dist/clicksec/sourceSupport';
import { Alert, Group, Text } from '@mantine/core';
import { IconCircleCheck } from '@tabler/icons-react';

import type { PipelineSource } from '@/pipelines/types';

type Props = {
  source: PipelineSource;
  /** A host or runtime prerequisite for this kind, if it has one. */
  prerequisite: string | null;
};

/**
 * States what this source has actually been shown to do at runtime, from the
 * shared support matrix. Component presence is not support (C04), so
 * anything short of a proven managed pipeline is a visible warning.
 */
export default function SourceRuntimeSupportNotice({
  source,
  prerequisite,
}: Props) {
  const support = sourceRuntimeSupport(source);
  const title = SOURCE_RUNTIME_STATUS_LABELS[support.status];

  if (support.status === 'proven') {
    return (
      <div role="status" aria-label="Runtime support">
        <Group gap={6} wrap="nowrap" align="flex-start">
          <IconCircleCheck
            size={16}
            aria-hidden
            color="var(--color-text-success)"
          />
          <Text size="xs" c="var(--color-text-muted)">
            <Text span size="xs" fw={600} c="var(--color-text)">
              {title}.
            </Text>{' '}
            {support.summary}
          </Text>
        </Group>
      </div>
    );
  }

  return (
    // Mantine's Alert sets its own landmark role once it has a title, so the
    // status role and name live on an explicit wrapper.
    <div role="status" aria-label="Runtime support">
      <Alert
        variant={support.status === 'unsupported' ? 'danger' : 'warning'}
        title={title}
      >
        <Text size="sm">{support.summary}</Text>
        {prerequisite != null && (
          <Text size="sm" mt={4}>
            Runtime prerequisite: {prerequisite}
          </Text>
        )}
      </Alert>
    </div>
  );
}
