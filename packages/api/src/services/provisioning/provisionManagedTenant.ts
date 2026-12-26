import { randomBytes, randomUUID } from 'node:crypto';

import { managedObjectId } from '@/services/clicksecManagedBindingSchemas';
import {
  type ManagedGeneration,
  type ManagedTenant,
  type ManagedTenantRegistry,
  ManagedTenantRegistrySchema,
} from '@/services/clicksecManagedTenantBinding';

type Effects = {
  host: string;
  endpoint: string;
  load: () => Promise<ManagedTenantRegistry>;
  save: (registry: ManagedTenantRegistry) => Promise<void>;
  ensureStorage: (tenant: ManagedTenant) => Promise<void>;
  beginAudit: (
    tenant: ManagedTenant,
    generation: ManagedGeneration,
  ) => Promise<void>;
  completeAudit: (
    tenant: ManagedTenant,
    generation: ManagedGeneration,
  ) => Promise<void>;
  ensureMetadata: (tenant: ManagedTenant) => Promise<void>;
  retire: (
    tenant: ManagedTenant,
    retired: ManagedTenant['retired'][number],
  ) => Promise<void>;
};
export type ProvisionOptions = {
  rotate?: boolean;
  expectedGeneration?: number;
  reason?: string;
};
const objectId = () => randomBytes(12).toString('hex');
const newGeneration = (teamId: string, generation: number, reason: string) => {
  const identity = randomBytes(8).toString('hex');
  return {
    generation,
    audit: {
      correlationId: randomUUID(),
      operation:
        generation === 1 ? ('provision' as const) : ('rotate' as const),
      reason,
      completed: false,
    },
    reader: {
      username: `cs_${teamId}_${identity}_r${generation}`,
      password: randomBytes(32).toString('hex'),
    },
    writer: {
      username: `cs_${teamId}_${identity}_w${generation}`,
      password: randomBytes(32).toString('hex'),
    },
  };
};

/** Called only by the process holding the registry's operating-system lock.
 * Durable intent precedes effects; every effect must be idempotent.
 */
export async function provisionManagedTenant(
  teamId: string,
  options: ProvisionOptions,
  effects: Effects,
): Promise<ManagedTenant> {
  managedObjectId.parse(teamId);
  if (
    options.rotate &&
    (!options.reason?.trim() || options.reason.trim().length > 500)
  )
    throw new Error('Rotation requires a nonempty reason');
  const registry = ManagedTenantRegistrySchema.parse(await effects.load());
  const save = async () => {
    registry.revision += 1;
    await effects.save(ManagedTenantRegistrySchema.parse(registry));
  };
  let tenant = registry.teams.find(item => item.teamId === teamId);
  if (
    options.rotate &&
    (!tenant?.active ||
      !Number.isInteger(options.expectedGeneration) ||
      options.expectedGeneration! < 1)
  )
    throw new Error('Rotation requires an active expected generation');
  if (!tenant) {
    tenant = {
      teamId,
      connectionId: objectId(),
      sourceIds: {
        logs: objectId(),
        traces: objectId(),
        metrics: objectId(),
        sessions: objectId(),
      },
      database: `clicksec_${teamId}_${randomBytes(8).toString('hex')}`,
      databaseUuid: randomUUID(),
      host: effects.host,
      endpoint: effects.endpoint,
      pending: newGeneration(teamId, 1, 'Automatic managed team provisioning'),
      retired: [],
    };
    registry.teams.push(tenant);
    await save();
  }
  if (tenant.host !== effects.host || tenant.endpoint !== effects.endpoint)
    throw new Error('Managed tenant storage endpoint changed');
  if (options.rotate) {
    if (tenant.active!.generation === options.expectedGeneration) {
      if (!tenant.pending) {
        if (
          !tenant.active!.audit.completed ||
          tenant.retired.some(entry => !entry.revoked)
        )
          throw new Error('Managed writer retirement is incomplete');
        tenant.pending = newGeneration(
          teamId,
          tenant.active!.generation + 1,
          options.reason!.trim(),
        );
        await save();
      }
    } else if (
      tenant.active!.generation !== options.expectedGeneration! + 1 ||
      tenant.pending
    )
      throw new Error('Managed generation conflict');
  }
  const current = tenant.pending ?? tenant.active!;
  if (options.rotate && current.audit.reason !== options.reason!.trim())
    throw new Error('Managed rotation reason changed');
  // Its correlation was durably saved with the generation before the ledger
  // or any credential effect. Recovery always reuses this exact intent.
  await effects.beginAudit(tenant, current);
  await effects.ensureStorage(tenant);
  if (tenant.pending) {
    await effects.ensureMetadata(tenant);
    if (tenant.active)
      tenant.retired.push({
        generation: tenant.active.generation,
        reader: tenant.active.reader.username,
        writer: tenant.active.writer.username,
        revoked: false,
      });
    tenant.active = tenant.pending;
    delete tenant.pending;
    await save();
  } else {
    await effects.ensureMetadata(tenant);
  }
  for (const retired of tenant.retired) {
    if (!retired.revoked) {
      await effects.retire(tenant, retired);
      retired.readerRevoked = true;
      retired.revoked = true;
      await save();
    }
  }
  if (
    !current.audit.completed &&
    tenant.retired.every(entry => entry.revoked)
  ) {
    await effects.completeAudit(tenant, current);
    current.audit.completed = true;
    await save();
  }
  return tenant;
}
