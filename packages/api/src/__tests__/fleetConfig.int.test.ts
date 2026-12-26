import mongoose from 'mongoose';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { FleetConfigValidationError } from '@/fleet/fleetConfigSchema';
import {
  getFleetConfig,
  getOrCreateFleetConfig,
  mutateFleetConfig,
} from '@/fleet/fleetConfigService';
import { FleetConfigModel } from '@/models/fleetConfig';
import Team from '@/models/team';
import {
  applyVersionedMutation,
  VersionConflictError,
  VersionHistoryModel,
} from '@/models/versionHistory';
import { MAX_PIPELINE_DOCUMENT_BYTES } from '@/pipelines/schema';

const actor = () => ({
  userId: new mongoose.Types.ObjectId().toString(),
  email: 'fleet-operator@example.test',
});

describe('FleetConfig transactional history', () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([FleetConfigModel.init(), VersionHistoryModel.init()]);
  });

  afterEach(async () => {
    await clearDBCollections();
  });

  afterAll(async () => {
    await closeDB();
  });

  it('keeps exactly one version-one document per team across repeated reads', async () => {
    const [teamA, teamB] = await Team.create([
      { name: 'Fleet config team A' },
      { name: 'Fleet config team B' },
    ]);

    await Promise.all(
      Array.from({ length: 4 }, () =>
        getOrCreateFleetConfig(teamA._id.toString()),
      ),
    );
    await getOrCreateFleetConfig(teamB._id.toString());
    await getOrCreateFleetConfig(teamA._id.toString());

    expect(await FleetConfigModel.countDocuments({ team: teamA._id })).toBe(1);
    expect(await FleetConfigModel.countDocuments({ team: teamB._id })).toBe(1);
    expect(await FleetConfigModel.countDocuments({})).toBe(2);
    expect(await getFleetConfig(teamA._id.toString())).toMatchObject({
      team: teamA._id,
      schemaVersion: 1,
      version: 1,
      content: {},
      lastKnownGoodVersion: 1,
    });
    expect(await VersionHistoryModel.countDocuments({})).toBe(0);
  });

  it('preserves modification time on reads and observes the next fleet version', async () => {
    const team = await Team.create({ name: 'Read-only fleet polls' });
    const initialized = await getOrCreateFleetConfig(team._id.toString());
    expect(initialized.createdAt).toBeInstanceOf(Date);
    expect(initialized.updatedAt).toBeInstanceOf(Date);
    const previousChange = new Date('2026-10-01T00:00:00Z');
    await FleetConfigModel.updateOne(
      { _id: initialized._id, team: team._id },
      { $set: { updatedAt: previousChange } },
      { timestamps: false },
    );

    for (let poll = 0; poll < 3; poll++) {
      const current = await getOrCreateFleetConfig(team._id.toString());
      expect(current.updatedAt).toEqual(previousChange);
    }

    const changed = await mutateFleetConfig({
      team: team._id.toString(),
      expectedVersion: 1,
      actor: actor(),
      mutate: () => ({ receiverHardening: true }),
    });
    const current = await getOrCreateFleetConfig(team._id.toString());
    expect(current.version).toBe(2);
    expect(current.content).toEqual({ receiverHardening: true });
    expect(current.updatedAt).toEqual(changed.updatedAt);
    expect(current.updatedAt.getTime()).toBeGreaterThan(
      previousChange.getTime(),
    );
  });

  it('atomically links content version two to its immutable audit snapshot', async () => {
    const team = await Team.create({ name: 'Version history team' });

    const result = await mutateFleetConfig({
      team: team._id.toString(),
      expectedVersion: 1,
      actor: actor(),
      mutate: content => ({ ...content, receiverHardening: true }),
      reason: 'Harden receiver binding',
    });

    expect(result).toMatchObject({
      team: team._id,
      schemaVersion: 1,
      version: 2,
      content: { receiverHardening: true },
      lastKnownGoodVersion: 1,
    });
    const history = await VersionHistoryModel.findOne({ team: team._id })
      .lean()
      .orFail();
    expect(history).toMatchObject({
      team: team._id,
      entityKind: 'fleet-config',
      entityId: result._id,
      version: 2,
      before: {},
      after: { receiverHardening: true },
      reason: 'Harden receiver binding',
      actor: { email: 'fleet-operator@example.test' },
    });
    expect(history.at).toBeInstanceOf(Date);
    expect(history.before).not.toHaveProperty('lastKnownGoodVersion');
    expect(history.after).not.toHaveProperty('activeRollout');
    expect(
      await VersionHistoryModel.countDocuments({ entityKind: 'pipeline' }),
    ).toBe(0);
  });

  it('does not let a team target another team document', async () => {
    const [teamA, teamB] = await Team.create([
      { name: 'Tenant isolation team A' },
      { name: 'Tenant isolation team B' },
    ]);
    const configA = await getOrCreateFleetConfig(teamA._id.toString());

    await expect(
      applyVersionedMutation({
        model: FleetConfigModel,
        filter: { _id: configA._id, team: teamB._id },
        expectedVersion: 1,
        actor: actor(),
        mutate: () => ({ crossedTenant: true }),
      }),
    ).rejects.toMatchObject({
      name: 'VersionConflictError',
      statusCode: 409,
    });

    expect(await FleetConfigModel.findById(configA._id).lean()).toMatchObject({
      team: teamA._id,
      version: 1,
      content: {},
    });
    expect(await VersionHistoryModel.countDocuments({})).toBe(0);
  });

  it('rejects oversized content before either transaction write', async () => {
    const team = await Team.create({ name: 'Bounded content team' });

    await expect(
      mutateFleetConfig({
        team: team._id.toString(),
        expectedVersion: 1,
        actor: actor(),
        mutate: () => ({
          credential: `CLICKSEC_TEST_SECRET_${'x'.repeat(
            MAX_PIPELINE_DOCUMENT_BYTES,
          )}`,
        }),
      }),
    ).rejects.toBeInstanceOf(FleetConfigValidationError);

    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({
      version: 1,
      content: {},
    });
    expect(await VersionHistoryModel.countDocuments({})).toBe(0);
  });

  it('aborts the content update when the history insert fails', async () => {
    const team = await Team.create({ name: 'Atomic abort team' });
    await getOrCreateFleetConfig(team._id.toString());
    const database = mongoose.connection.db;
    if (database == null) throw new Error('Expected a MongoDB connection');
    await database.command({
      collMod: VersionHistoryModel.collection.collectionName,
      validator: { $expr: { $eq: [1, 0] } },
      validationLevel: 'strict',
    });
    try {
      await expect(
        mutateFleetConfig({
          team: team._id.toString(),
          expectedVersion: 1,
          actor: actor(),
          mutate: () => ({ shouldRollback: true }),
        }),
      ).rejects.toMatchObject({ code: 121 });
    } finally {
      await database.command({
        collMod: VersionHistoryModel.collection.collectionName,
        validator: {},
      });
    }

    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({
      version: 1,
      content: {},
    });
    expect(await VersionHistoryModel.countDocuments({})).toBe(0);
  });

  it('allows exactly one concurrent writer at one expected version', async () => {
    const team = await Team.create({ name: 'Concurrent writer team' });
    await getOrCreateFleetConfig(team._id.toString());

    const results = await Promise.allSettled([
      mutateFleetConfig({
        team: team._id.toString(),
        expectedVersion: 1,
        actor: actor(),
        mutate: () => ({ writer: 'first' }),
      }),
      mutateFleetConfig({
        team: team._id.toString(),
        expectedVersion: 1,
        actor: actor(),
        mutate: () => ({ writer: 'second' }),
      }),
    ]);
    const winners = results.filter(result => result.status === 'fulfilled');
    const losers = results.filter(result => result.status === 'rejected');

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (losers[0]?.status !== 'rejected') {
      throw new Error('Expected one rejected writer');
    }
    expect(losers[0].reason).toBeInstanceOf(VersionConflictError);
    expect(losers[0].reason).toMatchObject({ statusCode: 409 });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({
      version: 2,
    });
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
  });
});
