import { objectHash } from '@hyperdx/common-utils/dist/core/utils';

/**
 * Tells a receiver such as incident.io which messages are about the same
 * problem. Every release must make the same id from the same problem.
 */
export const eventIdOf = (
  {
    alertId,
    isGrouped,
    groupId,
  }: { alertId?: unknown; isGrouped?: unknown; groupId?: unknown },
  channelId: string,
) =>
  objectHash({
    alertId,
    channel: { type: 'webhook', id: channelId },
    isGrouped,
    ...(groupId ? { groupId } : {}),
  });
