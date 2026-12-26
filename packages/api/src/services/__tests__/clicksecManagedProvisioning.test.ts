import type { ManagedTenantRegistry } from '@/services/clicksecManagedTenantBinding';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';

const teamId = '507f1f77bcf86cd799439011';

it('records immutable tenant credentials before effects and publishes both bindings after storage and metadata', async () => {
  let registry: ManagedTenantRegistry = { version: 2, revision: 0, teams: [] };
  const steps: string[] = [];
  const result = await provisionManagedTenant(
    teamId,
    {},
    {
      host: 'http://127.0.0.1:8123',
      endpoint: 'tcp://127.0.0.1:9000',
      load: async () => structuredClone(registry),
      save: async value => {
        registry = structuredClone(value);
        steps.push('save');
      },
      beginAudit: async () => {
        steps.push('audit-intent');
      },
      completeAudit: async () => {
        steps.push('audit-outcome');
      },
      ensureStorage: async tenant => {
        steps.push('storage');
        expect(registry.teams[0].pending).toEqual(tenant.pending);
        expect(registry.teams[0].active).toBeUndefined();
      },
      ensureMetadata: async tenant => {
        steps.push('metadata');
        expect(tenant.pending?.generation).toBe(1);
      },
      retire: async () => {
        steps.push('retire');
      },
    },
  );
  expect(steps).toEqual([
    'save',
    'audit-intent',
    'storage',
    'metadata',
    'save',
    'audit-outcome',
    'save',
  ]);
  expect(result.active?.generation).toBe(1);
  expect(registry.teams[0].pending).toBeUndefined();
  expect(result.active?.reader.username).not.toBe(
    result.active?.writer.username,
  );
  expect(result.active?.reader.password).not.toBe(
    result.active?.writer.password,
  );
  expect(result.active?.reader.password.length).toBeGreaterThanOrEqual(32);
});

it('does not let a retried old rotation consume a newer pending generation', async () => {
  let registry: ManagedTenantRegistry = { version: 2, revision: 0, teams: [] };
  const effects = {
    host: 'http://127.0.0.1:8123',
    endpoint: 'tcp://127.0.0.1:9000',
    load: async () => structuredClone(registry),
    save: async (value: ManagedTenantRegistry) => {
      registry = structuredClone(value);
    },
    beginAudit: async () => {},
    completeAudit: async () => {},
    ensureStorage: async () => {},
    ensureMetadata: async () => {},
    retire: async () => {},
  };
  await provisionManagedTenant(teamId, {}, effects);
  await provisionManagedTenant(
    teamId,
    {
      rotate: true,
      expectedGeneration: 1,
      reason: 'Routine credential rotation',
    },
    effects,
  );
  const tenant = registry.teams[0];
  tenant.pending = {
    ...tenant.active!,
    generation: 3,
    audit: {
      ...tenant.active!.audit,
      correlationId: '23994662-a6ea-4e7a-a74c-02b7639dc967',
      completed: false,
    },
    reader: { username: 'pending_r3', password: 'pending-secret' },
    writer: { username: 'pending_w3', password: 'pending-secret-other' },
  };
  const before = structuredClone(registry);
  await expect(
    provisionManagedTenant(
      teamId,
      {
        rotate: true,
        expectedGeneration: 1,
        reason: 'Routine credential rotation',
      },
      effects,
    ),
  ).rejects.toThrow('generation conflict');
  expect(registry).toEqual(before);
});

it.each(['storage', 'metadata', 'publication', 'retirement'] as const)(
  'recovers a %s crash without generating replacement intent',
  async crash => {
    let registry: ManagedTenantRegistry = {
      version: 2,
      revision: 0,
      teams: [],
    };
    let failure = false;
    const effects = {
      host: 'http://127.0.0.1:8123',
      endpoint: 'tcp://127.0.0.1:9000',
      load: async () => structuredClone(registry),
      save: async (value: ManagedTenantRegistry) => {
        if (
          failure &&
          crash === 'publication' &&
          value.teams[0].active?.generation === 2
        )
          throw new Error('crash');
        registry = structuredClone(value);
      },
      beginAudit: async () => {},
      completeAudit: async () => {},
      ensureStorage: async () => {
        if (failure && crash === 'storage') throw new Error('crash');
      },
      ensureMetadata: async () => {
        if (failure && crash === 'metadata') throw new Error('crash');
      },
      retire: async () => {
        if (failure && crash === 'retirement') throw new Error('crash');
      },
    };
    await provisionManagedTenant(teamId, {}, effects);
    failure = true;
    await expect(
      provisionManagedTenant(
        teamId,
        {
          rotate: true,
          expectedGeneration: 1,
          reason: 'Routine credential rotation',
        },
        effects,
      ),
    ).rejects.toThrow('crash');
    const saved = structuredClone(registry.teams[0]);
    failure = false;
    const result = await provisionManagedTenant(
      teamId,
      {
        rotate: true,
        expectedGeneration: 1,
        reason: 'Routine credential rotation',
      },
      effects,
    );
    expect(result.databaseUuid).toBe(saved.databaseUuid);
    const previous = (saved.pending ?? saved.active)!;
    expect(result.active).toEqual({
      ...previous,
      audit: { ...previous.audit, completed: true },
    });
    expect(result.retired).toEqual([
      expect.objectContaining({ generation: 1, revoked: true }),
    ]);
    expect(result.pending).toBeUndefined();
  },
);

it('rotates a team whose file still has the removed native entries', async () => {
  let registry: ManagedTenantRegistry = { version: 2, revision: 0, teams: [] };
  const retired: string[] = [];
  const effects = {
    host: 'http://127.0.0.1:8123',
    endpoint: 'tcp://127.0.0.1:9000',
    load: async () => structuredClone(registry),
    save: async (value: ManagedTenantRegistry) => {
      registry = structuredClone(value);
    },
    beginAudit: async () => {},
    completeAudit: async () => {},
    ensureStorage: async () => {},
    ensureMetadata: async () => {},
    retire: async (
      _tenant: unknown,
      entry: ManagedTenantRegistry['teams'][number]['retired'][number],
    ) => {
      retired.push(entry.writer);
    },
  };
  await provisionManagedTenant(teamId, {}, effects);
  const stored = registry.teams[0];
  const oldWriter = stored.active!.writer.username;
  const lease = [{ version: 'clicksec.managed-writer-lease-group.v1' }];
  stored.active!.nativeOriginals = { format: 'clicksec.otlp-output.v1' };
  stored.active!.writerSnapshot = { reference: { generation: 1 } };
  stored.writerLeaseGroups = lease;

  // An ordinary reconcile saves the entries back as found.
  await provisionManagedTenant(teamId, {}, effects);
  expect(registry.teams[0].active).toEqual(stored.active);

  const rotated = await provisionManagedTenant(
    teamId,
    {
      rotate: true,
      expectedGeneration: 1,
      reason: 'Routine credential rotation',
    },
    effects,
  );
  expect(rotated.active).not.toHaveProperty('nativeOriginals');
  expect(rotated.active).not.toHaveProperty('writerSnapshot');
  expect(registry.teams[0].writerLeaseGroups).toEqual(lease);
  // The lease no longer keeps the old writer alive.
  expect(retired).toEqual([oldWriter]);
});
