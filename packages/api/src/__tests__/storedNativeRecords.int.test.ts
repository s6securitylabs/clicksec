import mongoose from 'mongoose';

import { rollbackPipeline } from '@/controllers/pipelineHistory';
import {
  createPipeline,
  deletePipeline,
  getPipeline,
  listPipelines,
  updatePipeline,
} from '@/controllers/pipelines';
import { getServer } from '@/fixtures';
import {
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import { claimArchiveExport } from '@/lake/archiveWorkerLease';
import {
  listLifecycleOperations,
  requestLifecycleCancellation,
} from '@/lifecycle/pipelineLifecycleQueries';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import {
  createLifecycleOperation,
  serializeLifecycleOperation,
} from '@/lifecycle/pipelineLifecycleStore';
import { AgentModel } from '@/models/agent';
import { PipelineModel } from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import StoragePolicy from '@/models/storagePolicy';
import User from '@/models/user';
import { VersionHistoryModel } from '@/models/versionHistory';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';

/**
 * The native delivery code is gone (#32), but installs may still have what it
 * wrote. These records are inserted directly, the way an older release left
 * them, because nothing can create them any more.
 */
const teamId = '64b000000000000000000001';
const otherTeamId = '64b000000000000000000009';
const team = new mongoose.Types.ObjectId(teamId);
const pipelineId = new mongoose.Types.ObjectId('64b000000000000000000002');
const actor = {
  userId: '64b000000000000000000003',
  email: 'owner@example.test',
};
const at = new Date('2026-10-07T02:00:00Z');
const leftoverCollections = [
  'nativearchivemanifests',
  'nativearchiveproviderbindings',
  'nativearchiveproducerintents',
];

const definition = {
  schemaVersion: 1,
  version: 1,
  name: 'Stored pipeline',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'sdk', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'sdk', to: 'hot' }],
  destinations: [
    {
      name: 'hot',
      destinationId: '60000000-0000-4000-8000-000000000001',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
};
const storePipeline = (extra: Record<string, unknown> = {}) =>
  PipelineModel.collection.insertOne({
    ...definition,
    _id: pipelineId,
    team,
    createdAt: at,
    updatedAt: at,
    nativeRetainedSourceProfile: 'clicksec.native-retained-source-profile.v1',
    nativeUsagePlanNonce: '10000000-0000-4000-8000-000000000001',
    ...extra,
  } as never);

const lakeDestination = {
  name: 'hot',
  destinationId: '60000000-0000-4000-8000-000000000002',
  kind: 'lake-firehose',
  enabled: true,
  signals: ['logs'],
  brokers: ['tls://kafka.example.test:9093'],
};

const storeNativeExport = async () => {
  const { insertedId } =
    await PipelineLifecycleOperationModel.collection.insertOne({
      team,
      pipeline: pipelineId,
      actor: { ...actor, userId: new mongoose.Types.ObjectId(actor.userId) },
      reason: 'Export from an older release',
      kind: 'export',
      target: { kind: 'export', digest: 'a'.repeat(64) },
      expectedPipelineVersion: 1,
      idempotencyKey: 'older-native-export',
      intentDigest: 'b'.repeat(64),
      state: 'requested',
      stateVersion: 1,
      active: true,
      originalDeadline: new Date(at.getTime() + 60_000),
      denominator: { status: 'pending-discovery' },
      horizon: {
        profile: 'native-snapshot',
        destinationId: lakeDestination.destinationId,
        table: 'logs_otlp_v1',
        resourceProfile: 'bounded-v1',
        publication: { providerId: 'private-provider' },
        nativeSnapshot: { credentials: { token: 'private-token' } },
      },
      caps: { maxAttempts: 8, maxCommands: 256, maxHistory: 256 },
      commands: [],
      history: [
        {
          from: null,
          to: 'requested',
          stateVersion: 1,
          at,
          actor: {
            ...actor,
            userId: new mongoose.Types.ObjectId(actor.userId),
          },
          reason: 'Export from an older release',
        },
      ],
      createdAt: at,
      updatedAt: at,
    } as never);
  return insertedId.toString();
};

describe('records left by the removed native delivery code', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await Promise.all([
      PipelineModel.init(),
      PipelineLifecycleOperationModel.init(),
      StoragePolicy.init(),
    ]);
  });
  afterEach(async () => {
    await server.clearDBs();
    for (const name of leftoverCollections)
      await mongoose.connection.collection(name).deleteMany({});
  });
  afterAll(async () => server.stop());

  it('loads and edits a pipeline that has the old marker fields', async () => {
    await storePipeline();
    const [listed] = await listPipelines(teamId);
    expect(listed).toMatchObject({ name: 'Stored pipeline', version: 1 });
    expect(JSON.stringify(listed)).not.toContain('native');
    await PipelineModel.findById(pipelineId)
      .select('+nativeRetainedSourceProfile +nativeUsagePlanNonce')
      .orFail();
    const edited = await updatePipeline(
      teamId,
      pipelineId.toString(),
      { ...definition, name: 'Renamed pipeline' },
      actor,
    );
    expect(edited).toMatchObject({ name: 'Renamed pipeline', version: 2 });
  });

  it('loads and updates an agent that has the old fields', async () => {
    await AgentModel.collection.insertOne({
      team,
      instanceUid: '01'.repeat(16),
      sequenceNum: 1,
      capabilities: 3,
      role: 'gateway',
      lastSeen: at,
      nativeUsagePlanNonce: '10000000-0000-4000-8000-000000000002',
      lifecycleInstructionCursor: 2,
      createdAt: at,
      updatedAt: at,
    } as never);
    const agent = await AgentModel.findOne({ team })
      .select('+nativeUsagePlanNonce +lifecycleInstructionCursor')
      .orFail();
    agent.sequenceNum = 2;
    await agent.save();
    expect((await AgentModel.findOne({ team }).orFail()).sequenceNum).toBe(2);
  });

  it('shows an unfinished native export without private details and never runs it', async () => {
    await storePipeline();
    await storeNativeExport();
    const operations = await listLifecycleOperations({
      teamId,
      pipelineId: pipelineId.toString(),
    });
    expect(operations).toHaveLength(1);
    const shown = serializeLifecycleOperation(operations[0]);
    expect(shown).toMatchObject({
      state: 'requested',
      horizon: { profile: 'native-snapshot', table: 'logs_otlp_v1' },
    });
    expect(JSON.stringify(shown)).not.toContain('private-');
    await expect(
      claimArchiveExport('ordinary-worker', new Date()),
    ).resolves.toBeNull();
  });

  it('closes an unfinished native export on cancel, so the pipeline can export again', async () => {
    await storePipeline();
    const operationId = await storeNativeExport();
    const now = new Date();
    const ordinaryExport = () =>
      createLifecycleOperation({
        teamId,
        pipelineId: pipelineId.toString(),
        actor,
        request: parseLifecycleRequest({
          kind: 'export',
          expectedPipelineVersion: 1,
          idempotencyKey: 'ordinary-export-0001',
          reason: 'Ordinary export',
          deadline: new Date(now.getTime() + 60_000).toISOString(),
          target: { kind: 'export', digest: 'c'.repeat(64) },
          horizon: {
            signal: 'logs',
            table: 'otel_logs',
            start: '2026-10-07T01:00:00Z',
            end: '2026-10-07T01:01:00Z',
            rowLimit: 100,
            byteLimit: 1_000_000,
          },
        }),
      });
    await expect(ordinaryExport()).rejects.toMatchObject({
      reason: 'lifecycle-operation-active',
    });
    const cancelled = await requestLifecycleCancellation({
      teamId,
      pipelineId: pipelineId.toString(),
      operationId,
      actor,
      reason: 'No longer supported',
    });
    expect(cancelled).toMatchObject({ state: 'cancelled', active: false });
    await expect(ordinaryExport()).resolves.toMatchObject({ created: true });
    const claimed = await claimArchiveExport('ordinary-worker', new Date());
    expect(claimed?.idempotencyKey).toBe('ordinary-export-0001');
  });

  it.each(leftoverCollections)(
    'refuses a legal hold while the team has a record in %s',
    async name => {
      await ensureStoragePolicy(teamId);
      await ensureStoragePolicy(otherTeamId);
      await mongoose.connection.collection(name).insertOne({ team });
      const hold = (owner: string) =>
        createLegalHold({
          teamId: owner,
          actorId: actor.userId,
          reason: 'Keep evidence',
        });
      await expect(hold(teamId)).rejects.toMatchObject({ statusCode: 503 });
      expect(
        (await StoragePolicy.findOne({ teamId }).orFail()).holds,
      ).toHaveLength(0);
      await expect(hold(otherTeamId)).resolves.toMatchObject({
        policyVersion: 2,
      });
    },
  );

  it('refuses a rollback that would bring a lake-firehose destination back', async () => {
    await storePipeline({ version: 2 });
    const { version: _version, ...snapshot } = definition;
    const before = { tombstone: true };
    const saved = (version: number, destinations: unknown[]) => ({
      team,
      entityKind: 'pipeline',
      entityId: pipelineId,
      version,
      actor,
      at,
      before,
      after: { ...snapshot, destinations },
    });
    await VersionHistoryModel.collection.insertMany([
      saved(1, [
        definition.destinations[0],
        { ...lakeDestination, name: 'archive' },
      ]),
      saved(2, definition.destinations),
    ] as never);
    await expect(
      rollbackPipeline(
        teamId,
        pipelineId.toString(),
        { expectedVersion: 2, targetVersion: 1 },
        actor,
      ),
    ).rejects.toThrow('lake-firehose destination is not available');
    expect(await getPipeline(teamId, pipelineId.toString())).toMatchObject({
      version: 2,
      destinations: [{ kind: 'clickhouse' }],
    });
  });

  /** A draft with its lake destination on, as an older release saved it. */
  const storeLakePipeline = async (enabled = false, withHistory = true) => {
    const saved = {
      enabled,
      routes: [
        { from: 'sdk', to: 'hot' },
        { from: 'sdk', to: 'archive' },
      ],
      destinations: [
        definition.destinations[0],
        { ...lakeDestination, name: 'archive' },
      ],
    };
    await storePipeline(saved);
    const { version, ...snapshot } = { ...definition, ...saved };
    if (withHistory)
      await VersionHistoryModel.collection.insertOne({
        team,
        entityKind: 'pipeline',
        entityId: pipelineId,
        version,
        actor,
        at,
        before: { tombstone: true },
        after: snapshot,
      } as never);
    const stored = await getPipeline(teamId, pipelineId.toString());
    expect(stored?.destinations).toHaveLength(2);
    const { id: _id, createdAt: _c, updatedAt: _u, ...current } = stored!;
    return current;
  };
  type Stored = Awaited<ReturnType<typeof storeLakePipeline>>;
  const save = (next: Stored) =>
    updatePipeline(teamId, pipelineId.toString(), next, actor);
  const lakeOff = (current: Stored): Stored => ({
    ...current,
    destinations: current.destinations.map(destination =>
      destination.kind === 'lake-firehose'
        ? { ...destination, enabled: false }
        : destination,
    ),
  });
  const withoutLake = (current: Stored): Stored => ({
    ...current,
    routes: current.routes.filter(({ to }) => to !== 'archive'),
    destinations: current.destinations.filter(
      ({ kind }) => kind !== 'lake-firehose',
    ),
  });

  it('loads a stored lake-firehose pipeline and lets it be turned off, but not added', async () => {
    const current = await storeLakePipeline();
    await expect(save({ ...current, enabled: true })).rejects.toThrow(
      'lake-firehose destination is not available',
    );

    await save(lakeOff(current));
    const off = await getPipeline(teamId, pipelineId.toString());
    expect(off?.version).toBe(2);
    expect(
      off?.destinations.map(({ kind, enabled }) => [kind, enabled]),
    ).toEqual(
      expect.arrayContaining([
        ['clickhouse', true],
        ['lake-firehose', false],
      ]),
    );
    await expect(save({ ...current, version: 2 })).resolves.toMatchObject({
      version: 3,
    });

    await expect(
      createPipeline(
        teamId,
        {
          ...definition,
          name: 'New lake pipeline',
          destinations: [lakeDestination],
        },
        actor,
      ),
    ).rejects.toThrow('lake-firehose destination is not available');
  });

  it('lets the lake-firehose destination be removed from a draft, which can then be turned on', async () => {
    const current = await storeLakePipeline();
    await save(withoutLake(current));
    const stored = await getPipeline(teamId, pipelineId.toString());
    expect(stored?.destinations.map(({ kind }) => kind)).toEqual([
      'clickhouse',
    ]);
    await expect(
      save({ ...withoutLake(current), version: 2, enabled: true }),
    ).resolves.toMatchObject({ enabled: true, version: 3 });
  });

  it('lets a lake-firehose draft be deleted', async () => {
    await storeLakePipeline();
    await expect(
      deletePipeline(teamId, pipelineId.toString(), 1, actor),
    ).resolves.toBe(true);
    expect(await getPipeline(teamId, pipelineId.toString())).toBeNull();
  });

  it.each([
    ['is on', true, true, 'on-lake-firehose'],
    ['has no history', false, false, 'has-been-on'],
  ] as const)(
    'keeps the lake-firehose destination when the pipeline %s',
    async (_name, enabled, withHistory, refusal) => {
      await User.create({
        _id: actor.userId,
        email: actor.email,
        team: teamId,
        role: 'admin',
      });
      // A connected gateway could otherwise start the safe-change workflow.
      await AgentModel.create({
        team,
        instanceUid: '02'.repeat(16),
        sequenceNum: 1,
        capabilities: 3,
        role: 'gateway',
        lastSeen: new Date(),
        labels: { 'gateway-id': 'a', 'gateway-incarnation': 'a' },
        componentInventory: {
          receivers: ['otlp'],
          processors: [],
          exporters: [],
          extensions: ['file_storage', 'opamp'],
          connectors: ['clicksec_lifecycle'],
          hash: 'a'.repeat(64),
          reportedAt: new Date(),
        },
      });
      const current = await storeLakePipeline(enabled, withHistory);
      const refused = {
        reason: 'phase8-drain-required',
        message: PIPELINE_REFUSAL_MESSAGES[refusal],
      };
      await expect(save(lakeOff(current))).rejects.toMatchObject(refused);
      await expect(save(withoutLake(current))).rejects.toMatchObject(refused);
      await expect(
        deletePipeline(teamId, pipelineId.toString(), 1, actor),
      ).rejects.toMatchObject(refused);
      expect(await PipelineLifecycleOperationModel.countDocuments()).toBe(0);
      expect(await getPipeline(teamId, pipelineId.toString())).toMatchObject({
        version: 1,
        enabled,
      });
      // Edits that leave the destinations alone still work.
      await expect(
        save({ ...current, name: 'Still editable' }),
      ).resolves.toMatchObject({ name: 'Still editable' });
    },
  );
});
