import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import { z } from 'zod';

import { connectDB } from '@/models';
import { managedObjectId } from '@/services/clicksecManagedBindingSchemas';
import { ensureManagedMetadata } from '@/services/provisioning/managedMetadata';
import {
  beginManagedGenerationAudit,
  completeManagedGenerationAudit,
} from '@/services/provisioning/managedProvisioningAudit';
import { getManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import {
  ensureManagedStorage,
  retireManagedGeneration,
} from '@/services/provisioning/managedStorage';
import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';
import { toTeamId } from '@/storage/core';
import { teamExists } from '@/storage/teams';
import {
  setBusinessContext,
  withOperationMetrics,
} from '@/utils/instrumentation';

const commandSchema = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('provision'), teamId: managedObjectId }),
  z.strictObject({
    command: z.literal('rotate'),
    teamId: managedObjectId,
    expectedGeneration: z.number().int().positive(),
    reason: z.string().trim().min(1).max(500),
  }),
  z.strictObject({ command: z.literal('recover') }),
]);

async function execute(): Promise<void> {
  const config = await getManagedProvisioningConfig();
  const path = process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE;
  if (!path) throw new Error('Managed registry unavailable');
  const command = commandSchema.parse(JSON.parse(process.argv[2] ?? ''));
  await connectDB();
  const registry = await loadPrivateRegistry(path);
  const teams =
    command.command === 'recover'
      ? registry.teams.map(tenant => tenant.teamId)
      : [command.teamId];
  for (const teamId of teams)
    if (!(await teamExists(toTeamId(teamId))))
      throw new Error('Managed team unavailable');
  const admin = createNativeClient({
    url: config.host,
    username: config.username,
    password: config.password,
    log: { level: 127 },
  });
  try {
    for (const teamId of teams) {
      setBusinessContext({ teamId });
      await withOperationMetrics(
        'clicksec.managed_team.reconcile',
        async () => {
          // Native SQL errors can echo secret-bearing CREATE USER statements.
          // Replace them within the private child before any span/log sees them.
          try {
            await provisionManagedTenant(
              teamId,
              command.command === 'rotate'
                ? {
                    rotate: true,
                    expectedGeneration: command.expectedGeneration,
                    reason: command.reason,
                  }
                : {},
              {
                host: config.host,
                endpoint: config.endpoint,
                load: () => loadPrivateRegistry(path),
                save: value => savePrivateRegistry(path, value),
                beginAudit: beginManagedGenerationAudit,
                completeAudit: completeManagedGenerationAudit,
                ensureStorage: tenant =>
                  ensureManagedStorage(tenant, admin, config),
                ensureMetadata: ensureManagedMetadata,
                retire: (tenant, retired) =>
                  retireManagedGeneration(admin, tenant, retired),
              },
            );
          } catch {
            throw new Error('Managed team reconciliation incomplete');
          }
        },
      );
    }
  } finally {
    await admin.close();
  }
}

if (require.main === module) {
  void execute()
    .then(
      () => {
        process.exitCode = 0;
      },
      () => {
        process.exitCode = 1;
      },
    )
    .finally(() => mongoose.disconnect());
}
