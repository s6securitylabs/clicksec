import type {
  ManagedTenant,
  ManagedTenantRegistry,
} from '@/services/clicksecManagedTenantBinding';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';

const teamId = '507f1f77bcf86cd799439011';
const fixture = () => {
  let registry: ManagedTenantRegistry = { version: 2, revision: 0, teams: [] };
  const effects = {
    host: 'http://127.0.0.1:8123',
    endpoint: 'tcp://127.0.0.1:9000',
    load: async () => structuredClone(registry),
    save: async (value: ManagedTenantRegistry) => {
      registry = structuredClone(value);
    },
    beginAudit: jest
      .fn<Promise<void>, [ManagedTenant, { generation: number }]>()
      .mockResolvedValue(undefined),
    completeAudit: jest
      .fn<Promise<void>, [ManagedTenant, { generation: number }]>()
      .mockResolvedValue(undefined),
    ensureStorage: jest.fn().mockResolvedValue(undefined),
    ensureMetadata: jest.fn().mockResolvedValue(undefined),
    retire: jest.fn().mockResolvedValue(undefined),
  };
  return { effects, state: () => registry };
};

it('persists one correlation before audit and refuses credential effects when the ledger is unavailable', async () => {
  const { effects, state } = fixture();
  effects.beginAudit.mockRejectedValueOnce(new Error('ledger unavailable'));
  await expect(provisionManagedTenant(teamId, {}, effects)).rejects.toThrow(
    'ledger unavailable',
  );
  const before = structuredClone(state().teams[0].pending!);
  expect(before).toHaveProperty(
    'audit.correlationId',
    expect.stringMatching(/^[a-f0-9-]{36}$/),
  );
  expect(effects.ensureStorage).not.toHaveBeenCalled();
  expect(state().teams[0].active).toBeUndefined();
  const completed = await provisionManagedTenant(teamId, {}, effects);
  expect(completed.active!.reader).toEqual(before.reader);
  expect(completed.active!.writer).toEqual(before.writer);
  expect(Reflect.get(completed.active!, 'audit').correlationId).toBe(
    Reflect.get(before, 'audit').correlationId,
  );
  expect(
    effects.beginAudit.mock.calls.map(
      ([, value]) => Reflect.get(value, 'audit').correlationId,
    ),
  ).toEqual([
    Reflect.get(before, 'audit').correlationId,
    Reflect.get(before, 'audit').correlationId,
  ]);
});

it('retains unknown audit acknowledgement and reuses the published generation on recovery', async () => {
  const { effects, state } = fixture();
  effects.completeAudit.mockRejectedValueOnce(
    new Error('audit acknowledgement lost'),
  );
  await expect(provisionManagedTenant(teamId, {}, effects)).rejects.toThrow(
    'acknowledgement lost',
  );
  const before = structuredClone(state().teams[0].active!);
  expect(before).toHaveProperty('audit.completed', false);
  const result = await provisionManagedTenant(teamId, {}, effects);
  expect(result.active!.reader).toEqual(before.reader);
  expect(result.active!.writer).toEqual(before.writer);
  expect(result.active).toHaveProperty('audit.completed', true);
  expect(
    effects.completeAudit.mock.calls.map(
      ([, value]) => Reflect.get(value, 'audit').correlationId,
    ),
  ).toEqual([
    Reflect.get(before, 'audit').correlationId,
    Reflect.get(before, 'audit').correlationId,
  ]);
});

it('requires a rotation reason before intent and completes its audit only after old principals are retired', async () => {
  const { effects, state } = fixture();
  await provisionManagedTenant(teamId, {}, effects);
  const before = structuredClone(state());
  await expect(
    provisionManagedTenant(
      teamId,
      { rotate: true, expectedGeneration: 1 },
      effects,
    ),
  ).rejects.toThrow('reason');
  expect(state()).toEqual(before);
  effects.completeAudit.mockImplementationOnce(async () => {
    expect(state().teams[0].retired[0].revoked).toBe(true);
  });
  const result = await provisionManagedTenant(
    teamId,
    {
      rotate: true,
      expectedGeneration: 1,
      reason: 'Routine credential rotation',
    },
    effects,
  );
  expect(result.active).toHaveProperty(
    'audit.reason',
    'Routine credential rotation',
  );
  expect(result.active).toHaveProperty('audit.operation', 'rotate');
});
