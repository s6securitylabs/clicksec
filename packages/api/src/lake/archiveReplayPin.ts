import {
  HttpLakeCatalogClient,
  productionLakeConfigurationFromEnvironment,
  resolvedArchiveUrl,
} from '@/lake/productionLakeReader';
import type { ReplayHorizon } from '@/lifecycle/replayContract';

/** Resolve a server-trusted immutable metadata object before recording intent. */
export async function pinArchiveReplay(
  horizon: Extract<ReplayHorizon, { profile: 'durable-long' }>,
) {
  const configuration = productionLakeConfigurationFromEnvironment();
  if (configuration.catalogUrl == null || configuration.warehouseId == null)
    throw new Error('Archive catalog is not configured');
  const table = await new HttpLakeCatalogClient(configuration.catalogUrl).table(
    {
      warehouseId: configuration.warehouseId,
      namespace: horizon.source.namespace,
      table: horizon.source.table,
    },
  );
  resolvedArchiveUrl(configuration, horizon.owner, table.location);
  if (
    table.metadataLocation == null ||
    !(table.snapshotIds ?? [table.snapshotId]).includes(
      horizon.source.snapshotId,
    )
  )
    throw new Error('Immutable archive snapshot metadata is unavailable');
  const metadata = new URL(table.metadataLocation);
  const location = new URL(table.location);
  if (
    metadata.protocol !== location.protocol ||
    metadata.hostname !== location.hostname ||
    !metadata.pathname.startsWith(
      `${location.pathname.replace(/\/$/, '')}/metadata/`,
    ) ||
    metadata.search ||
    metadata.hash
  )
    throw new Error('Archive metadata pin is outside the authenticated table');
  return {
    ...horizon,
    source: { ...horizon.source, metadataLocation: table.metadataLocation },
  };
}
