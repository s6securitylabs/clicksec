import mongoose from 'mongoose';

import { rollbackPipeline } from '@/controllers/pipelineHistory';
import {
  createPipeline,
  deletePipeline,
  getPipeline,
  listPipelines,
  type PipelineResponse,
  updatePipeline,
} from '@/controllers/pipelines';
import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import User from '@/models/user';
import {
  VersionConflictError,
  VersionHistoryModel,
} from '@/models/versionHistory';
import * as neverTurnedOn from '@/pipelines/neverTurnedOn';
import {
  PIPELINE_REFUSAL_MESSAGES,
  type PipelineRefusal,
} from '@/pipelines/queueLifecycleService';

/** Changing and deleting drafts, against a real database (#85). */
const teamId = '64b000000000000000000001';
const actor = {
  userId: '64b000000000000000000003',
  email: 'owner@example.test',
};
const REMOTE_ID = '60000000-0000-4000-8000-000000000001';
const SECOND_ID = '60000000-0000-4000-8000-000000000002';

const remote = (overrides: Record<string, unknown> = {}) => ({
  destinationId: REMOTE_ID,
  name: 'remote',
  kind: 'otlp-http',
  enabled: true,
  signals: ['logs'],
  endpoint: 'https://otlp.example.test:4318',
  ...overrides,
});
const second = (overrides: Record<string, unknown> = {}) =>
  remote({ destinationId: SECOND_ID, name: 'second', ...overrides });
const definition = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  version: 1,
  name: 'Draft',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [
    { from: 'otlp-in', to: 'remote' },
    { from: 'otlp-in', to: 'second' },
  ],
  destinations: [remote(), second()],
  ...overrides,
});
const onlyRemote = {
  routes: [{ from: 'otlp-in', to: 'remote' }],
  destinations: [remote()],
};
const inputOf = ({
  id: _id,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  ...input
}: PipelineResponse) => input;

const create = (overrides: Record<string, unknown> = {}) =>
  createPipeline(teamId, definition(overrides), actor);
const update = (
  pipeline: PipelineResponse,
  overrides: Record<string, unknown>,
) =>
  updatePipeline(
    teamId,
    pipeline.id,
    { ...inputOf(pipeline), ...overrides },
    actor,
  ).then(updated => updated!);
const remove = (pipeline: PipelineResponse) =>
  deletePipeline(
    teamId,
    pipeline.id,
    pipeline.version,
    actor,
    'Not needed any more',
  );
const refusal = (kind: PipelineRefusal) => ({
  statusCode: 409,
  reason: 'phase8-drain-required',
  message: PIPELINE_REFUSAL_MESSAGES[kind],
});
const historyOf = (id: string) =>
  VersionHistoryModel.find({ entityId: id }).sort({ version: 1 }).lean();
const stateOf = async (id: string) => ({
  pipeline: await PipelineModel.findById(id).lean(),
  history: await historyOf(id),
});

/**
 * Writes one more version straight to the database. An edge pipeline cannot be
 * turned off through the API, but older releases and the gateway workflow can
 * leave one that is off after having been on.
 */
const storeNextVersion = async (id: string, enabled: boolean) => {
  const [last] = (await historyOf(id)).slice(-1);
  const version = last.version + 1;
  await PipelineModel.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(id) },
    { $set: { enabled, version } },
  );
  const { _id, ...record } = last;
  await VersionHistoryModel.collection.insertOne({
    ...record,
    version,
    before: last.after,
    after: { ...last.after, enabled },
  } as never);
  return (await getPipeline(teamId, id))!;
};

const changes: Array<
  [string, (pipeline: PipelineResponse) => Promise<unknown>]
> = [
  [
    'add a destination',
    pipeline =>
      update(pipeline, {
        destinations: [
          ...pipeline.destinations,
          remote({
            destinationId: '60000000-0000-4000-8000-000000000003',
            name: 'third',
          }),
        ],
      }),
  ],
  [
    'change a destination',
    pipeline =>
      update(pipeline, {
        destinations: [
          remote({ endpoint: 'https://next.example.test:4318' }),
          second(),
        ],
      }),
  ],
  [
    'turn a destination off',
    pipeline =>
      update(pipeline, {
        destinations: [remote({ enabled: false }), second()],
      }),
  ],
  ['remove a destination', pipeline => update(pipeline, onlyRemote)],
  [
    'change the target role',
    pipeline => update(pipeline, { target: { role: 'gateway' } }),
  ],
  ['delete it', remove],
];

describe('pipeline drafts', () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([PipelineModel.init(), VersionHistoryModel.init()]);
  });
  beforeEach(async () => {
    await User.create({
      _id: actor.userId,
      email: actor.email,
      team: teamId,
      role: 'admin',
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(closeDB);

  describe('that were never turned on', () => {
    it.each(changes)('lets a person %s', async (_name, change) => {
      const draft = await create();
      await change(draft);
      expect((await historyOf(draft.id)).map(({ version }) => version)).toEqual(
        [1, 2],
      );
    });

    it('saves each change and reads it back', async () => {
      const draft = await create();
      const changed = await update(draft, {
        destinations: [
          remote({ endpoint: 'https://next.example.test:4318' }),
          second({ enabled: false }),
        ],
      });
      expect(await getPipeline(teamId, draft.id)).toMatchObject({
        version: 2,
        destinations: [
          { endpoint: 'https://next.example.test:4318', enabled: true },
          { enabled: false },
        ],
      });
      await update(changed, onlyRemote);
      const stored = await getPipeline(teamId, draft.id);
      expect(stored?.destinations).toHaveLength(1);
      expect(stored?.version).toBe(3);
    });

    it('can be changed and turned on in one save, and is protected afterwards', async () => {
      const draft = await create();
      const on = await update(draft, { ...onlyRemote, enabled: true });
      expect(on).toMatchObject({ enabled: true, version: 2 });
      await expect(remove(on)).rejects.toMatchObject(refusal('on-edge'));
    });

    it('can be put back to an earlier version with other destinations', async () => {
      const draft = await create();
      await update(draft, onlyRemote);
      const restored = await rollbackPipeline(
        teamId,
        draft.id,
        { expectedVersion: 2, targetVersion: 1 },
        actor,
      );
      expect(restored).toMatchObject({ version: 3 });
      expect(restored?.destinations).toHaveLength(2);
    });

    it('leaves the usual history when deleted, and frees the name', async () => {
      const draft = await create();
      await expect(remove(draft)).resolves.toBe(true);
      expect(await getPipeline(teamId, draft.id)).toBeNull();
      expect(await listPipelines(teamId)).toEqual([]);
      const [created, deleted] = await historyOf(draft.id);
      expect(deleted).toMatchObject({
        version: 2,
        before: created.after,
        after: { tombstone: true },
        actor: { email: actor.email },
        reason: 'Not needed any more',
      });
      expect(await PipelineModel.findById(draft.id).lean()).toMatchObject({
        version: 2,
        tombstonedAt: expect.any(Date),
      });
      await expect(create()).resolves.toMatchObject({ name: 'Draft' });
      await expect(
        rollbackPipeline(
          teamId,
          draft.id,
          { expectedVersion: 2, targetVersion: 1 },
          actor,
        ),
      ).rejects.toMatchObject(refusal('deleted'));
    });
  });

  describe('that are on, or were on before', () => {
    it.each(changes)('refuses to %s while it is on', async (_name, change) => {
      const pipeline = await create({ enabled: true });
      const before = await stateOf(pipeline.id);
      await expect(change(pipeline)).rejects.toMatchObject(refusal('on-edge'));
      expect(await stateOf(pipeline.id)).toEqual(before);
    });

    it.each(changes)(
      'refuses to %s after it was turned on and later off',
      async (_name, change) => {
        const draft = await create();
        await update(draft, { enabled: true });
        const off = await storeNextVersion(draft.id, false);
        expect(off).toMatchObject({ enabled: false, version: 3 });
        const before = await stateOf(draft.id);
        await expect(change(off)).rejects.toMatchObject(refusal('has-been-on'));
        expect(await stateOf(draft.id)).toEqual(before);
      },
    );

    it('refuses a rollback to other destinations after it was on', async () => {
      const draft = await create();
      const smaller = await update(draft, onlyRemote);
      await update(smaller, { enabled: true });
      await storeNextVersion(draft.id, false);
      await expect(
        rollbackPipeline(
          teamId,
          draft.id,
          { expectedVersion: 4, targetVersion: 1 },
          actor,
        ),
      ).rejects.toMatchObject(refusal('has-been-on'));
    });

    it('names the gateways when a gateway pipeline cannot use the safe workflow', async () => {
      const pipeline = await create({
        enabled: true,
        target: { role: 'gateway' },
      });
      await expect(remove(pipeline)).rejects.toMatchObject(
        refusal('on-gateway'),
      );
    });
  });

  describe('whose history does not prove it', () => {
    const cases: Array<[string, (id: string) => Promise<unknown>]> = [
      [
        'has no history at all, like one from before history was kept',
        id => VersionHistoryModel.collection.deleteMany({ entityId: oid(id) }),
      ],
      [
        'has history only from a later version on',
        id =>
          VersionHistoryModel.collection.deleteOne({
            entityId: oid(id),
            version: 1,
          }),
      ],
      [
        'has a gap in its history',
        id =>
          VersionHistoryModel.collection.deleteOne({
            entityId: oid(id),
            version: 2,
          }),
      ],
      [
        'has a first record that is not its creation',
        id =>
          VersionHistoryModel.collection.updateOne(
            { entityId: oid(id), version: 1 },
            { $set: { before: { enabled: false } } },
          ),
      ],
      [
        'was on before an edit that recorded it as off',
        id =>
          VersionHistoryModel.collection.updateOne(
            { entityId: oid(id), version: 2 },
            { $set: { 'before.enabled': true } },
          ),
      ],
    ];
    const oid = (id: string) => new mongoose.Types.ObjectId(id);

    it.each(cases)('is refused when it %s', async (_name, spoil) => {
      const draft = await create();
      const renamed = await update(draft, { name: 'Two' });
      const third = await update(renamed, { name: 'Three' });
      await spoil(draft.id);
      const before = await stateOf(draft.id);
      await expect(remove(third)).rejects.toMatchObject(refusal('has-been-on'));
      await expect(update(third, onlyRemote)).rejects.toMatchObject(
        refusal('has-been-on'),
      );
      expect(await stateOf(draft.id)).toEqual(before);
    });

    it('does not count history that belongs to another team', async () => {
      const draft = await create();
      await VersionHistoryModel.collection.updateMany(
        { entityId: oid(draft.id) },
        { $set: { team: new mongoose.Types.ObjectId() } },
      );
      await expect(remove(draft)).rejects.toMatchObject(refusal('has-been-on'));
    });
  });

  describe('when two people act at once', () => {
    it.each(changes)(
      'keeps a pipeline turned on just after the first check, and refuses to %s',
      async (_name, change) => {
        const draft = await create();
        // Turn it on in the gap between the first check and the write.
        const check = neverTurnedOn.wasNeverTurnedOn;
        jest
          .spyOn(neverTurnedOn, 'wasNeverTurnedOn')
          .mockImplementationOnce(async (...input) => {
            const result = await check(...input);
            await update(draft, { enabled: true });
            return result;
          });
        await expect(change(draft)).rejects.toBeInstanceOf(
          VersionConflictError,
        );
        const stored = await getPipeline(teamId, draft.id);
        expect(stored).toMatchObject({ enabled: true, version: 2 });
        expect(stored?.destinations).toEqual(draft.destinations);
        expect(await historyOf(draft.id)).toHaveLength(2);
      },
    );

    it('lets exactly one of turning on and deleting win', async () => {
      for (let round = 0; round < 10; round += 1) {
        const draft = await create({ name: `Race ${round}` });
        const results = await Promise.allSettled([
          update(draft, { enabled: true }),
          remove(draft),
        ]);
        expect(
          results.filter(({ status }) => status === 'fulfilled'),
        ).toHaveLength(1);
        const [turnedOn] = results;
        const row = await PipelineModel.findById(draft.id).lean().orFail();
        expect(row.version).toBe(2);
        expect(row.enabled).toBe(turnedOn.status === 'fulfilled');
        expect(row.tombstonedAt == null).toBe(turnedOn.status === 'fulfilled');
        expect(await historyOf(draft.id)).toHaveLength(2);
      }
    });

    it('refuses a delete or rollback made against an older version', async () => {
      const draft = await create();
      await update(draft, { enabled: true });
      await expect(remove(draft)).rejects.toBeInstanceOf(VersionConflictError);
      await expect(
        rollbackPipeline(
          teamId,
          draft.id,
          { expectedVersion: 1, targetVersion: 1 },
          actor,
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
    });
  });
});

/** Every optional setting must survive the database unchanged (#82). */
describe('pipeline settings saved to the database', () => {
  beforeAll(connectDB);
  afterEach(clearDBCollections);
  afterAll(closeDB);

  const when = {
    scope: 'record',
    attribute: 'service.name',
    values: ['sshd', 'sudo'],
  };
  const conditional = [
    { from: 'otlp-in', to: 'remote', when, continueMatching: false },
    { from: 'otlp-in', to: 'second', continueMatching: true },
  ];

  it('creates, edits, reloads and restores routes with a condition', async () => {
    const created = await create({ routes: conditional });
    expect(created.routes).toEqual(conditional);
    expect((await getPipeline(teamId, created.id))?.routes).toEqual(
      conditional,
    );

    const edited = [
      {
        from: 'otlp-in',
        to: 'remote',
        when: { ...when, scope: 'resource', values: ['cron'] },
      },
      { from: 'otlp-in', to: 'second', continueMatching: false },
    ];
    await update(created, { routes: edited });
    expect((await getPipeline(teamId, created.id))?.routes).toEqual(edited);
    expect((await historyOf(created.id))[1]).toMatchObject({
      before: { routes: conditional },
      after: { routes: edited },
    });

    await rollbackPipeline(
      teamId,
      created.id,
      { expectedVersion: 2, targetVersion: 1 },
      actor,
    );
    expect((await getPipeline(teamId, created.id))?.routes).toEqual(
      conditional,
    );
  });

  it('adds a condition to a pipeline that was stored without one', async () => {
    const created = await create();
    expect(created.routes).toEqual(definition().routes);
    await update(created, { routes: conditional });
    expect((await getPipeline(teamId, created.id))?.routes).toEqual(
      conditional,
    );
  });

  it('keeps the file and Kafka source settings', async () => {
    const secretRef = (name: string) => ({ secretRef: { kind: 'env', name } });
    const kafka = {
      kind: 'kafka',
      brokers: ['broker.example.test:9093'],
      topic: 'events',
    };
    const sources = [
      { name: 'files', kind: 'filelog', include: ['/a.log'], startAt: 'end' },
      {
        ...kafka,
        name: 'kafka-full',
        encoding: 'otlp_json',
        initialOffset: 'earliest',
        tls: {
          ca: secretRef('KAFKA_CA'),
          client: {
            certificate: secretRef('KAFKA_CERT'),
            key: secretRef('KAFKA_KEY'),
          },
        },
      },
      // An empty object means "use TLS with the system's certificates".
      { ...kafka, name: 'kafka-system-ca', tls: {} },
    ];
    const created = await create({
      sources,
      routes: sources.map(({ name }) => ({ from: name, to: 'remote' })),
    });
    expect((await getPipeline(teamId, created.id))?.sources).toEqual(sources);
    await update(created, { name: 'Edited' });
    expect((await getPipeline(teamId, created.id))?.sources).toEqual(sources);
  });
});
