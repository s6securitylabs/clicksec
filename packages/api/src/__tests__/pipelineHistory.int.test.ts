import mongoose from 'mongoose';

import { createPipeline, updatePipeline } from '@/controllers/pipelines';
import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import {
  VersionConflictError,
  VersionHistoryModel,
} from '@/models/versionHistory';

const definition = (name: string, version = 1) => ({
  schemaVersion: 1,
  version,
  name,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
});

const actor = () => ({
  userId: new mongoose.Types.ObjectId().toString(),
  email: 'pipeline-history@example.test',
});

describe('Pipeline transactional history', () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([PipelineModel.init(), VersionHistoryModel.init()]);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });

  afterAll(async () => {
    await closeDB();
  });

  it('commits create actor/time and exact immutable before/after bytes', async () => {
    const team = await Team.create({ name: 'Pipeline create history' });
    const at = new Date('2026-08-30T10:00:00.000Z');
    const created = await createPipeline(
      team._id.toString(),
      definition('History source'),
      actor(),
      at,
    );

    const history = await VersionHistoryModel.findOne({
      team: team._id,
      entityKind: 'pipeline',
      entityId: created.id,
      version: 1,
    })
      .lean()
      .orFail();
    expect(history.at).toEqual(at);
    expect(history.before).toEqual({ tombstone: true });
    expect(Buffer.from(JSON.stringify(history.after))).toEqual(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          name: 'History source',
          enabled: true,
          target: { role: 'edge' },
          sources: [{ name: 'otlp-in', kind: 'otlp' }],
          processors: [{ preset: 'batch-memory' }],
          routes: [{ from: 'otlp-in', to: 'primary' }],
          destinations: [
            {
              destinationId: created.destinations[0].destinationId,
              name: 'primary',
              enabled: true,
              signals: ['logs'],
              kind: 'clickhouse',
            },
          ],
        }),
      ),
    );
    expect(history.actor).toMatchObject({
      email: 'pipeline-history@example.test',
    });
  });

  it('allows exactly one of two writers at the same expected version', async () => {
    const team = await Team.create({ name: 'Pipeline writers' });
    const created = await createPipeline(
      team._id.toString(),
      definition('Writer source'),
      actor(),
    );

    const results = await Promise.allSettled([
      updatePipeline(
        team._id.toString(),
        created.id,
        definition('Writer one', 1),
        actor(),
      ),
      updatePipeline(
        team._id.toString(),
        created.id,
        definition('Writer two', 1),
        actor(),
      ),
    ]);

    expect(
      results.filter(result => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const loser = results.find(result => result.status === 'rejected');
    expect(loser).toMatchObject({
      status: 'rejected',
      reason: expect.any(VersionConflictError),
    });
    expect(await PipelineModel.findById(created.id).lean()).toMatchObject({
      version: 2,
    });
    expect(
      await VersionHistoryModel.countDocuments({
        entityKind: 'pipeline',
        entityId: created.id,
      }),
    ).toBe(2);
  });

  it('has no non-transactional fallback when a session is unavailable', async () => {
    const team = await Team.create({
      name: 'Pipeline transaction unavailable',
    });
    const created = await createPipeline(
      team._id.toString(),
      definition('Unavailable source'),
      actor(),
    );
    jest
      .spyOn(PipelineModel.db, 'startSession')
      .mockRejectedValueOnce(new Error('transactions unavailable'));

    await expect(
      updatePipeline(
        team._id.toString(),
        created.id,
        definition('Must not persist', 1),
        actor(),
      ),
    ).rejects.toThrow('transactions unavailable');
    expect(await PipelineModel.findById(created.id).lean()).toMatchObject({
      name: 'Unavailable source',
      version: 1,
    });
    expect(
      await VersionHistoryModel.countDocuments({ entityId: created.id }),
    ).toBe(1);
  });

  it('rolls back the pipeline write when immutable history insertion fails', async () => {
    const team = await Team.create({ name: 'Pipeline history fault' });
    const created = await createPipeline(
      team._id.toString(),
      definition('Fault source'),
      actor(),
    );
    const database = mongoose.connection.db;
    if (database == null) throw new Error('Expected a MongoDB connection');
    await database.command({
      collMod: VersionHistoryModel.collection.collectionName,
      validator: { requiredMissingField: { $exists: true } },
      validationLevel: 'strict',
    });
    try {
      await expect(
        updatePipeline(
          team._id.toString(),
          created.id,
          definition('Fault must roll back', 1),
          actor(),
        ),
      ).rejects.toMatchObject({ code: 121 });
    } finally {
      await database.command({
        collMod: VersionHistoryModel.collection.collectionName,
        validator: {},
      });
    }

    expect(await PipelineModel.findById(created.id).lean()).toMatchObject({
      name: 'Fault source',
      version: 1,
    });
    expect(
      await VersionHistoryModel.countDocuments({ entityId: created.id }),
    ).toBe(1);
  });
});
