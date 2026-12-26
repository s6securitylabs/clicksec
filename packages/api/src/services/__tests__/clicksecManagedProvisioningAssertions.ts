import { randomUUID } from 'node:crypto';

import type { ManagedTenant } from '@/services/clicksecManagedTenantBinding';
import type { ManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import type { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

export async function assertManagedExecutorOwnership(
  fixture: Awaited<ReturnType<typeof createOwnedFileFixture>>,
  registryFile: string,
  tenant: ManagedTenant,
  config: ManagedProvisioningConfig,
): Promise<void> {
  const adminFile = fixture.path('admin.json');
  await fixture.write(adminFile, JSON.stringify(config), { mode: 0o600 });
  process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED = 'true';
  process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE = adminFile;
  process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE = registryFile;
  const original = await loadPrivateRegistry(registryFile);
  try {
    expect((await resolveManagedTeamStorage(tenant.teamId)).database).toBe(
      tenant.database,
    );
    await expect(
      resolveManagedTeamStorage('507f1f77bcf86cd799439099'),
    ).rejects.toThrow('storage unavailable');
    const changed = structuredClone(original);
    changed.teams[0].databaseUuid = randomUUID();
    await savePrivateRegistry(registryFile, changed);
    await expect(resolveManagedTeamStorage(tenant.teamId)).rejects.toThrow(
      'storage unavailable',
    );
  } finally {
    await savePrivateRegistry(registryFile, original);
    delete process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED;
    delete process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE;
    delete process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE;
  }
}
