import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';
import { isManagedProvisioningConfigured } from '@/services/provisioning/managedProvisioningConfig';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';

/** Server-owned privileged execution; source connection credentials are never used. */
export async function resolveArchiveExecutionStorage(
  teamId: string,
  configuration: ProductionLakeConfiguration,
  legacyDatabase: string,
) {
  if (!isManagedProvisioningConfigured())
    return { configuration, database: legacyDatabase };
  const storage = await resolveManagedTeamStorage(teamId);
  return {
    database: storage.database,
    configuration: {
      ...configuration,
      clickhouseUrl: storage.host,
      clickhouseUser: storage.username,
      clickhousePassword: storage.password,
    },
  };
}
