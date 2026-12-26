import type { PipelineDestination } from '@/pipelines/destinations';
import { hasActiveLakeFirehose } from '@/pipelines/lakeFirehoseAvailability';
import type { PipelineDefinition } from '@/pipelines/schema';
import { BaseError, StatusCode } from '@/utils/errors';

const STILL_ALLOWED =
  'You can still change its name, sources, processors and routes. To send events somewhere else, create a new pipeline.';

/** What the person is told. Each says why, then what they can do instead. */
export const PIPELINE_REFUSAL_MESSAGES = {
  'on-edge': `This pipeline is on, so its collectors may still hold events waiting to be sent, and this change could lose them. ${STILL_ALLOWED}`,
  'on-gateway': `This pipeline is on, so its gateways may still hold events waiting to be sent, and this change could lose them. ClickSec can make the change safely only when the pipeline takes in and sends OpenTelemetry logs alone and every gateway is connected and up to date. Check your gateways and try again. ${STILL_ALLOWED}`,
  // The server cannot answer a collector while such a pipeline is on, so not
  // even the safe-change workflow can reach a gateway.
  'on-lake-firehose':
    'This pipeline is on and has a lake-firehose destination, which is not available. ClickSec cannot send its collectors a new config while that destination is on, so it cannot make sure that no events are still waiting to be sent. This change could lose them. There is no supported way to do this yet, so ask the person who runs this ClickSec installation for help. You can still change the pipeline’s name, sources, processors and routes.',
  'has-been-on': `This pipeline has been on before, or its history does not show that it never was. Collectors may still hold events waiting to be sent, and this change could lose them. ${STILL_ALLOWED}`,
  deleted:
    'This pipeline has been deleted, so an earlier version cannot be restored. Create a new pipeline instead.',
} as const;

export type PipelineRefusal = keyof typeof PIPELINE_REFUSAL_MESSAGES;

export const pipelineRefusal = (
  before: Readonly<
    Pick<PipelineDefinition, 'enabled' | 'target' | 'destinations'>
  >,
): PipelineRefusal => {
  if (!before.enabled) return 'has-been-on';
  return hasActiveLakeFirehose(before)
    ? 'on-lake-firehose'
    : `on-${before.target.role}`;
};

export class PipelineDrainRequiredError extends BaseError {
  readonly reason = 'phase8-drain-required' as const;

  constructor(refusal: PipelineRefusal) {
    super(
      'PipelineDrainRequiredError',
      StatusCode.CONFLICT,
      true,
      PIPELINE_REFUSAL_MESSAGES[refusal],
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const isRemoteDestination = (destination: PipelineDestination) =>
  destination.kind !== 'file';

const queueMaterial = (destination: PipelineDestination) => {
  const { name: _name, ...material } = destination;
  return JSON.stringify(material);
};

const changesRemoteQueueMaterial = (
  before: readonly PipelineDestination[],
  after: readonly PipelineDestination[],
) => {
  const beforeById = new Map(
    before.map(destination => [destination.destinationId, destination]),
  );
  const afterById = new Map(
    after.map(destination => [destination.destinationId, destination]),
  );
  const remoteIds = new Set([
    ...before.filter(isRemoteDestination).map(item => item.destinationId),
    ...after.filter(isRemoteDestination).map(item => item.destinationId),
  ]);

  for (const destinationId of remoteIds) {
    const previous = beforeById.get(destinationId);
    const next = afterById.get(destinationId);
    if (
      previous == null ||
      next == null ||
      !isRemoteDestination(previous) ||
      !isRemoteDestination(next) ||
      queueMaterial(previous) !== queueMaterial(next)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Refuses a change that could affect events waiting in a collector's queue. It
 * compares two definitions only, so it also refuses for a draft. The caller
 * then asks `authorizeBacklogChange` whether the change is safe after all.
 */
export const assertQueuePreservingPipelineMutation = (
  before: Readonly<
    Pick<PipelineDefinition, 'enabled' | 'target' | 'destinations'>
  >,
  after: PipelineDefinition | null,
) => {
  if (
    after == null ||
    (before.enabled && !after.enabled) ||
    before.target.role !== after.target.role ||
    changesRemoteQueueMaterial(before.destinations, after.destinations)
  ) {
    throw new PipelineDrainRequiredError(pipelineRefusal(before));
  }
};
