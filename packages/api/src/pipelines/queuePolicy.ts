import { validate as isUuid } from 'uuid';

import type { PipelineDestination } from '@/pipelines/destinations';
import type { DestinationTransportGroup } from '@/pipelines/destinationTransports';
import type { RemoteDestinationKind } from '@/pipelines/queuePolicyConfig';

export {
  REMOTE_QUEUE_POLICY_BY_KIND,
  REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND,
  type RemoteDestinationKind,
  remoteQueuePolicyFor,
} from '@/pipelines/queuePolicyConfig';

export type QueueRole = 'edge' | 'gateway';
export type QueueStorageIdentity = Readonly<{
  extensionId: string;
  directory: string;
}>;

const isRemoteKind = (destination: Pick<PipelineDestination, 'kind'>) =>
  destination.kind !== 'file';

export const isRemoteQueueDestination = (destination: {
  kind: PipelineDestination['kind'];
  enabled: boolean;
}): destination is {
  kind: RemoteDestinationKind;
  enabled: true;
} => destination.enabled && isRemoteKind(destination);

const isLowercaseOrDigit = (character: string) =>
  (character >= 'a' && character <= 'z') ||
  (character >= '0' && character <= '9');

const isQueuePathSafePipelineId = (value: string) => {
  if (
    value.length < 1 ||
    value.length > 64 ||
    !isLowercaseOrDigit(value[0] ?? '') ||
    !isLowercaseOrDigit(value.at(-1) ?? '')
  ) {
    return false;
  }
  let previousWasDash = false;
  for (const character of value) {
    if (character === '-') {
      if (previousWasDash) return false;
      previousWasDash = true;
    } else {
      if (!isLowercaseOrDigit(character)) return false;
      previousWasDash = false;
    }
  }
  return true;
};

export const queueStorageIdentity = ({
  role,
  pipelineId,
  destinationId,
  group,
}: {
  role: QueueRole;
  pipelineId: string;
  destinationId: string;
  group?: DestinationTransportGroup;
}): QueueStorageIdentity => {
  if (!isQueuePathSafePipelineId(pipelineId)) {
    throw new Error('Pipeline id is not queue-path safe');
  }
  if (!isUuid(destinationId)) {
    throw new Error('Destination id is not queue-path safe');
  }
  return {
    extensionId: `file_storage/queue-${role}-${pipelineId}-${destinationId}${group == null ? '' : `-${group}`}`,
    directory: `/var/lib/clicksec/queues/${role}/${pipelineId}/${destinationId}${group == null ? '' : `/${group}`}`,
  };
};

export const assertUniqueQueueStorageIdentities = (
  identities: readonly QueueStorageIdentity[],
) => {
  const extensionIds = new Set<string>();
  const directories = new Set<string>();
  for (const identity of identities) {
    if (
      extensionIds.has(identity.extensionId) ||
      directories.has(identity.directory)
    ) {
      throw new Error('Queue storage identity collision');
    }
    extensionIds.add(identity.extensionId);
    directories.add(identity.directory);
  }
};
