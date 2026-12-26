import { z } from 'zod';

import {
  managedEndpoint,
  managedHost,
  managedIdentifier,
  managedObjectId,
} from '@/services/clicksecManagedBindingSchemas';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';

/**
 * Older releases wrote these entries for native delivery, which has been
 * removed (#32). A file that has them must still load, so they are accepted as
 * found and saved back until that generation is replaced. Nothing reads them.
 */
const unusedEntry = z.unknown().optional();
const principal = z.strictObject({
  username: managedIdentifier,
  password: z.string().min(1).max(256),
});
const generation = z.strictObject({
  generation: z.number().int().positive(),
  reader: principal,
  writer: principal,
  nativeOriginals: unusedEntry,
  nativeOrigins: unusedEntry,
  writerSnapshot: unusedEntry,
  audit: z.strictObject({
    correlationId: z.string().uuid(),
    operation: z.enum(['provision', 'rotate']),
    reason: z.string().trim().min(1).max(500),
    completed: z.boolean(),
  }),
});
export const ManagedTenantSchema = z
  .strictObject({
    teamId: managedObjectId,
    connectionId: managedObjectId,
    sourceIds: z.strictObject({
      logs: managedObjectId,
      traces: managedObjectId,
      metrics: managedObjectId,
      sessions: managedObjectId,
    }),
    database: managedIdentifier,
    databaseUuid: z.string().uuid(),
    host: managedHost,
    endpoint: managedEndpoint,
    active: generation.optional(),
    pending: generation.optional(),
    retired: z
      .array(
        z.strictObject({
          generation: z.number().int().positive(),
          reader: managedIdentifier,
          writer: managedIdentifier,
          revoked: z.boolean(),
          readerRevoked: z.boolean().optional(),
          writerSnapshot: unusedEntry,
        }),
      )
      .max(100),
    writerLeaseGroups: unusedEntry,
    writerGraphSnapshots: unusedEntry,
  })
  .superRefine((tenant, context) => {
    if (!tenant.active && !tenant.pending)
      context.addIssue({ code: 'custom', message: 'Missing generation' });
    if (tenant.pending?.audit.completed)
      context.addIssue({
        code: 'custom',
        message: 'Pending audit cannot be complete',
      });
    for (const entry of [tenant.pending, tenant.active]) {
      if (
        entry &&
        entry.audit.operation !==
          (entry.generation === 1 ? 'provision' : 'rotate')
      )
        context.addIssue({
          code: 'custom',
          message: 'Audit operation does not match generation',
        });
    }
    if (
      tenant.pending &&
      tenant.pending.generation !== (tenant.active?.generation ?? 0) + 1
    )
      context.addIssue({
        code: 'custom',
        message: 'Invalid pending generation',
      });
  });

export const ManagedTenantRegistrySchema = z
  .strictObject({
    version: z.literal(2),
    revision: z.number().int().nonnegative(),
    teams: z.array(ManagedTenantSchema).max(1000),
  })
  .superRefine((registry, context) => {
    const ids = new Set<string>();
    for (const tenant of registry.teams) {
      const keys = [
        `team:${tenant.teamId}`,
        `connection:${tenant.connectionId}`,
        `database:${tenant.host}/${tenant.database}`,
        `uuid:${tenant.databaseUuid}`,
        ...Object.values(tenant.sourceIds).map(id => `source:${id}`),
      ];
      for (const entry of [tenant.active, tenant.pending]) {
        if (entry)
          keys.push(
            `user:${tenant.host}/${entry.reader.username}`,
            `user:${tenant.host}/${entry.writer.username}`,
            `audit:${entry.audit.correlationId}`,
          );
      }
      for (const entry of tenant.retired)
        keys.push(
          `user:${tenant.host}/${entry.reader}`,
          `user:${tenant.host}/${entry.writer}`,
        );
      for (const key of keys) {
        if (ids.has(key))
          context.addIssue({
            code: 'custom',
            message: 'Conflicting ownership',
          });
        ids.add(key);
      }
    }
  });
export type ManagedTenant = z.infer<typeof ManagedTenantSchema>;
export type ManagedGeneration = NonNullable<ManagedTenant['active']>;
export type ManagedTenantRegistry = z.infer<typeof ManagedTenantRegistrySchema>;
export const isManagedTenantRegistryConfigured = () =>
  process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE != null;

export async function readManagedTenantRegistry(
  path = process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE,
): Promise<ManagedTenantRegistry> {
  if (!path) throw new Error('Managed tenant registry unavailable');
  return ManagedTenantRegistrySchema.parse(
    JSON.parse(await readClicksecPrivateBindingFile(path)),
  );
}

export async function getManagedTenantBinding(
  teamId: string,
): Promise<ManagedTenant> {
  managedObjectId.parse(teamId);
  if (
    process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE != null ||
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE != null ||
    process.env.CLICKSEC_MANAGED_READ_ENABLED === 'false' ||
    process.env.CLICKSEC_MANAGED_WRITER_ENABLED === 'false'
  )
    throw new Error('Conflicting managed configuration');
  const registry = await readManagedTenantRegistry();
  const binding = registry.teams.find(tenant => tenant.teamId === teamId);
  if (!binding?.active)
    throw new Error('Managed tenant generation unavailable');
  return binding;
}
