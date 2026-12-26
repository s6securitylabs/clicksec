import { z } from 'zod';

import type { PipelineDefinition } from '@/pipelines/schema';
import { BaseError, StatusCode } from '@/utils/errors';

/**
 * The lake-firehose destination is switched off. A legal hold cannot protect
 * the Iceberg copy it makes, and that copy can outlive the one in ClickHouse.
 * Stored pipelines that have one still load. Issue #66 may bring it back.
 */
export class LakeFirehoseUnavailableError extends BaseError {
  constructor(description: string) {
    super(
      // The API returns this first value to the user.
      description,
      StatusCode.BAD_REQUEST,
      true,
      description,
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Only pipelines that are on reach a collector, so this is about one of those. */
export const LAKE_FIREHOSE_CONFIG_REFUSED =
  'This collector was not sent a config because one of its pipelines is on and has a lake-firehose destination, which is not available. The collector keeps the config it already has. That destination can be turned off or removed only in a pipeline that was never turned on. There is no way yet to do it in one that is on: see docs/clicksec/native-delivery-decision.md.';

const compiledConnectors = z
  .object({ connectors: z.record(z.unknown()).optional() })
  .passthrough();

/**
 * Refuses a finished collector config that would send to a lake-firehose
 * destination. It reads the config rather than the pipelines because a fleet
 * config can add components too. The destination cannot work without a
 * clicksec_archive connector, so looking for that is enough.
 */
export function assertConfigHasNoLakeFirehose(config: unknown) {
  const { connectors = {} } = compiledConnectors.parse(config);
  if (
    Object.keys(connectors).some(id => id.split('/')[0] === 'clicksec_archive')
  )
    throw new LakeFirehoseUnavailableError(LAKE_FIREHOSE_CONFIG_REFUSED);
}

type Saved = Pick<PipelineDefinition, 'enabled' | 'destinations'>;

const lakeDestinations = (pipeline: Saved | null) =>
  new Map(
    (pipeline?.destinations ?? [])
      .filter(destination => destination.kind === 'lake-firehose')
      .map(destination => [
        destination.destinationId,
        { active: pipeline?.enabled === true && destination.enabled },
      ]),
  );

/** Whether the pipeline is on and would send to a lake-firehose destination. */
export const hasActiveLakeFirehose = (pipeline: Saved) =>
  [...lakeDestinations(pipeline).values()].some(({ active }) => active);

/**
 * Refuses to add a lake-firehose destination or turn one on. One that is
 * already stored passes this check when it is edited, turned off or removed. For
 * a pipeline that has been on, the rule about waiting events still applies.
 */
export function assertNoNewLakeFirehose(before: Saved | null, after: Saved) {
  const stored = lakeDestinations(before);
  for (const [id, { active }] of lakeDestinations(after)) {
    const previous = stored.get(id);
    if (previous == null || (active && !previous.active))
      throw new LakeFirehoseUnavailableError(
        'The lake-firehose destination is not available, so it cannot be added or turned on.',
      );
  }
}
