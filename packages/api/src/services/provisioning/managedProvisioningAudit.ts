import { beginAudit, completeAudit } from '@/governance/audit';
import type {
  ManagedGeneration,
  ManagedTenant,
} from '@/services/clicksecManagedTenantBinding';

/** Only the private generation intent supplies recovery IDs. No HTTP input
 * supplies an actor, ledger correlation or credential operation. */
export async function beginManagedGenerationAudit(
  tenant: ManagedTenant,
  generation: ManagedGeneration,
): Promise<void> {
  await beginAudit({
    teamId: tenant.teamId,
    actorId: 'system:managed-provisioner',
    role: 'system',
    permission: 'credentials:manage',
    operation: `managed_credentials.${generation.audit.operation}`,
    correlationId: generation.audit.correlationId,
    reason: generation.audit.reason,
    version: `managed-generation:${generation.generation}`,
    resource: {
      type: 'managed_credentials',
      id: tenant.teamId,
      fromVersion: generation.generation - 1,
      toVersion: generation.generation,
    },
  });
}

export async function completeManagedGenerationAudit(
  tenant: ManagedTenant,
  generation: ManagedGeneration,
): Promise<void> {
  await completeAudit(tenant.teamId, generation.audit.correlationId, 200);
}
