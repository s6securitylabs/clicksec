import type { PipelineDefinition } from '@/pipelines/schema';
import { evaluationPreviewEnabled } from '@/services/evaluationPreview';
import { BaseError, StatusCode } from '@/utils/errors';

export const singleNodeCollectionEnabled = () =>
  evaluationPreviewEnabled() &&
  process.env.CLICKSEC_COLLECTION_ENABLED === 'true';

export const collectionSettingsMessage =
  "For live collection, use one OTLP log input on an edge Collector. Use one direct route that sends only logs to this installation's managed gateway.";
export const collectionConflictMessage =
  'This team already has an enabled OTLP log pipeline. Edit that pipeline instead.';

export function assertSupportedCollection(
  definition: PipelineDefinition,
): void {
  const [source] = definition.sources;
  const [destination] = definition.destinations;
  const [route] = definition.routes;
  if (
    definition.target.role !== 'edge' ||
    definition.sources.length !== 1 ||
    source?.kind !== 'otlp' ||
    definition.destinations.length !== 1 ||
    destination?.kind !== 'otlp-http' ||
    destination.endpoint !== 'managed-gateway' ||
    destination.authorization != null ||
    !destination.enabled ||
    destination.signals.length !== 1 ||
    destination.signals[0] !== 'logs' ||
    definition.routes.length !== 1 ||
    route?.from !== source.name ||
    route.to !== destination.name ||
    route.when != null
  ) {
    throw new BaseError(
      collectionSettingsMessage,
      StatusCode.BAD_REQUEST,
      true,
      collectionSettingsMessage,
    );
  }
}
