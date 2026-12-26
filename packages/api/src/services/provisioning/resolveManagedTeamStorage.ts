import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import { getManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import { assertManagedDatabaseOwnership } from '@/services/provisioning/managedStorage';

/** Internal provisioner/governance seam. Never expose this object to a route
 * response or let a caller replace its credentials/database.
 */
export async function resolveManagedTeamStorage(teamId: string): Promise<{
  host: string;
  database: string;
  username: string;
  password: string;
}> {
  try {
    const [tenant, config] = await Promise.all([
      getManagedTenantBinding(teamId),
      getManagedProvisioningConfig(),
    ]);
    if (tenant.host !== config.host || tenant.endpoint !== config.endpoint)
      throw new Error('Managed endpoint mismatch');
    const client = createNativeClient({
      url: config.host,
      username: config.username,
      password: config.password,
      log: { level: 127 },
    });
    try {
      await assertManagedDatabaseOwnership(client, tenant);
    } finally {
      await client.close();
    }
    return {
      host: config.host,
      database: tenant.database,
      username: config.username,
      password: config.password,
    };
  } catch {
    throw new Error('Managed team storage unavailable');
  }
}
