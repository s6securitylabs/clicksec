import { SourceSchema } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import Connection from '@/models/connection';
import { Source } from '@/models/source';
import Team from '@/models/team';
import type { ManagedTenantRegistry } from '@/services/clicksecManagedTenantBinding';
import { ensureManagedMetadata } from '@/services/provisioning/managedMetadata';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';

const uri = process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_MONGO_URI;
if (
  uri &&
  (process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_ISOLATED !== '1' ||
    !['localhost', '127.0.0.1'].includes(new URL(uri).hostname))
)
  throw new Error('Metadata proof requires an isolated loopback fixture');
const live = uri ? describe : describe.skip;

live('real managed source metadata setup', () => {
  it('idempotently creates correlated tenant Sources and a credential-free Connection', async () => {
    await mongoose.connect(uri!, {
      dbName: `clicksec_provision_metadata_${Date.now()}`,
    });
    try {
      const team = await Team.create({ name: 'Provisioning fixture' });
      let registry: ManagedTenantRegistry = {
        version: 2,
        revision: 0,
        teams: [],
      };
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
        ensureMetadata: ensureManagedMetadata,
        retire: async () => {},
      };
      const tenant = await provisionManagedTenant(team.id, {}, effects);
      await provisionManagedTenant(team.id, {}, effects);
      const connections = await Connection.find({ team: team._id }).select(
        '+password',
      );
      expect(connections).toHaveLength(1);
      expect(connections[0].password).toBe('');
      expect(connections[0].username).toBe('managed');
      const sources = await Source.find({ team: team._id });
      expect(sources).toHaveLength(4);
      const metadata = JSON.stringify({ connections, sources });
      for (const principal of [tenant.active!.reader, tenant.active!.writer]) {
        expect(metadata).not.toContain(principal.username);
        expect(metadata).not.toContain(principal.password);
      }
      for (const source of sources) {
        expect(
          SourceSchema.safeParse(JSON.parse(JSON.stringify(source))).success,
        ).toBe(true);
        expect(source.from.databaseName).toBe(tenant.database);
        expect(source.connection.toString()).toBe(tenant.connectionId);
      }
      expect(
        JSON.stringify(
          await mongoose.connection.db
            .collection('connections')
            .find({})
            .toArray(),
        ),
      ).not.toContain(tenant.active!.reader.password);
      const trace = sources.find(
        source => source.id === tenant.sourceIds.traces,
      )!;
      expect(trace).toHaveProperty('from.clicksecExactRead', 'transport-id-v0');
      expect(trace).toHaveProperty('from.clicksecTeamId', tenant.teamId);
      await Source.collection.updateOne(
        { _id: trace._id },
        {
          $set: {
            'from.clicksecTeamId': new mongoose.Types.ObjectId().toString(),
          },
        },
      );
      await expect(ensureManagedMetadata(tenant)).rejects.toThrow(
        'source binding changed',
      );
      await Source.collection.updateOne(
        { _id: trace._id },
        { $set: { 'from.clicksecTeamId': tenant.teamId } },
      );
      await expect(
        ensureManagedMetadata({
          ...tenant,
          teamId: new mongoose.Types.ObjectId().toString(),
        }),
      ).rejects.toThrow('team unavailable');
      await Connection.updateOne(
        { _id: tenant.connectionId },
        { $set: { host: 'http://caller-chosen.invalid' } },
      );
      await expect(ensureManagedMetadata(tenant)).rejects.toThrow(
        'connection binding changed',
      );
    } finally {
      await mongoose.disconnect();
    }
  });
});
