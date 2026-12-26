import {
  PresetDashboard,
  type PresetDashboardFilter,
  SourceKind,
  WebhookService,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { PipelineHistorySnapshotSchema } from '@/models/versionHistorySchema';
import type { CoreStorage } from '@/services/singleNodeHotContract';
import * as channels from '@/storage/channels';
import * as connections from '@/storage/connections';
import { newId, type TeamId, toTeamId, transaction } from '@/storage/core';
import * as dashboards from '@/storage/dashboards';
import * as hotStorage from '@/storage/hotStorage';
import * as notifications from '@/storage/notifications';
import {
  claimDelivery,
  finishDelivery,
} from '@/storage/notifications/allTeams';
import * as secrets from '@/storage/pipelineSecrets';
import * as sources from '@/storage/sources';
import * as teams from '@/storage/teams';
import { createTeam, registerUser } from '@/storage/teams/allTeams';
import * as versions from '@/storage/versions';
import { ensureTestSecretStore } from '@/testSupport/secretStore';

// Calls every function of every storage area as a second team, with the ids of
// records that belong to the first one. It must get nothing and change nothing.

const now = new Date('2026-01-02T03:04:05.678Z');
const digest = 'd'.repeat(64);
const correlationId = 'c0000000-0000-4000-8000-000000000000';

const channelInput: channels.ChannelInput = {
  kind: WebhookService.Generic,
  name: 'Receiver',
  summary: 'https://example.com/****',
  settings: {},
  secret: { url: 'https://example.com/first' },
};
const notificationText = { title: 'T', body: 'B', link: '', details: {} };
// The rest of what a provisioned dashboard has.
const NO_OPTIONS = {
  filters: [],
  savedQuery: null,
  savedQueryLanguage: null,
  savedFilterValues: [],
  containers: [],
};

type StoredRecord = { _id: unknown; team?: unknown; teamId?: unknown };

/** Everything in the database, as MongoDB holds it. */
async function everything(): Promise<Record<string, StoredRecord[]>> {
  const { db } = mongoose.connection;
  const collections = await db.listCollections().toArray();
  return Object.fromEntries(
    await Promise.all(
      collections.map(async ({ name }) => [
        name,
        await db
          .collection<StoredRecord>(name)
          .find()
          .sort({ _id: 1 })
          .toArray(),
      ]),
    ),
  );
}

async function firstTeam() {
  const team = await createTeam({
    name: 'First',
    collectorAuthenticationEnforced: true,
  });
  const id = toTeamId(team._id);
  const owner = await registerUser(
    { email: 'owner@example.test', role: 'owner', team: team._id },
    'TacoCat!2#4X',
  );
  const invite = await teams.createInvite(id, {
    email: 'invited@example.test',
    role: 'analyst',
    token: 'invite-token',
  });
  const token = await teams.createEnrollmentToken(id, {
    instanceUid: 'a'.repeat(32),
    digest,
    prefix: 'prefix',
    expiresAt: new Date(Date.now() + 3_600_000),
    createdBy: owner._id,
  });
  const audit = {
    actorId: owner.id,
    permission: 'team:manage',
    operation: 'test',
    reason: 'test',
    role: 'owner',
    version: '1',
  };
  await teams.addPendingAudit(id, { ...audit, correlationId });
  const finished = 'f0000000-0000-4000-8000-000000000000';
  await teams.addPendingAudit(id, { ...audit, correlationId: finished });
  await teams.finishAudit(id, finished, {
    outcome: 'allowed',
    statusCode: 200,
    completedAt: now,
  });
  const connectionValues = { name: 'First', host: 'http://x', username: 'u' };
  const reference = {
    passwordSecret: new mongoose.Types.ObjectId(),
    credentialRevision: 1,
  };
  const connection = await connections.createConnection(
    id,
    new mongoose.Types.ObjectId(),
    connectionValues,
    reference,
  );
  const secretValues = {
    name: 'First',
    keyId: 'a0000000-0000-4000-8000-000000000000',
    ciphertext: Buffer.from('not a real secret'),
  };
  const secret = await secrets.createSecret(id, secretValues);
  const secretOwner = {
    kind: 'notification-channel' as const,
    channelId: new mongoose.Types.ObjectId(),
  };
  const ownedSecret = await secrets.createSecret(id, {
    ...secretValues,
    name: 'Owned',
    owner: secretOwner,
  });
  // Storage does not check this value. Its callers do.
  const hot = {
    teamId: id,
    revision: 1,
    capabilityId: correlationId,
    installationId: 'installation',
  } as unknown as CoreStorage;
  await hotStorage.createHotStorage(id, hot);
  const sourceValues: sources.SourceValues = {
    kind: SourceKind.Log,
    name: 'First',
    connection: connection.id,
    from: { databaseName: 'default', tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
    defaultTableSelectExpression: 'Body',
  };
  const storedSource = await sources.createSource(id, sourceValues);
  const source = storedSource.id;
  const tile = {
    id: 'tile',
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    config: { source, select: '', where: '' },
  };
  const content = { tiles: [tile], tags: ['first'] };
  const values = { ...content, name: 'First' };
  const dashboard = await dashboards.createDashboard(id, {
    ...values,
    createdBy: owner._id,
  });
  const provisioned = { ...content, ...NO_OPTIONS };
  await dashboards.saveProvisionedDashboard(id, 'Provisioned', provisioned);
  const search = {
    name: 'First',
    source,
    select: '',
    where: '',
    whereLanguage: 'sql' as const,
    tags: ['first'],
  };
  const savedSearch = await dashboards.createSavedSearch(id, search);
  const favorite = await dashboards.addFavorite(id, owner.id, {
    resourceType: 'dashboard',
    resourceId: new mongoose.Types.ObjectId().toString(),
  });
  await dashboards.savePinnedFilter(id, source, {
    fields: ['level'],
    filters: {},
  });
  const presetFilter: PresetDashboardFilter = {
    id: '',
    name: 'Service',
    type: 'QUERY_EXPRESSION',
    expression: 'service',
    source,
    presetDashboard: PresetDashboard.Services,
  };
  const preset = await dashboards.createPresetFilter(id, presetFilter);
  await ensureTestSecretStore();
  const channel = await channels.createChannel(id, channelInput);
  const alertId = newId();
  const problem = { id: newId(), group: 'a', title: 'a', openedAt: now };
  const notice = { id: newId(), combined: false };
  await transaction(async db => {
    await notifications.openProblems(id, alertId, [problem], db);
    await notifications.announce(
      id,
      alertId,
      notice,
      [problem.id],
      notificationText,
      [
        {
          channelId: channel.id,
          channelName: channel.name,
          channelKind: channel.kind,
        },
      ],
      now,
      db,
    );
  });
  const pipelineVersion = {
    entityKind: 'pipeline' as const,
    entityId: newId(),
    version: 1,
    actor: { userId: owner.id, email: owner.email },
    at: now,
    before: { tombstone: true as const },
    after: PipelineHistorySnapshotSchema.parse({
      schemaVersion: 1,
      name: 'Draft',
      enabled: false,
      target: { role: 'edge' },
      sources: [{ name: 'otlp-in', kind: 'otlp' }],
      processors: [],
      routes: [{ from: 'otlp-in', to: 'remote' }],
      destinations: [
        {
          destinationId: 'a0000000-0000-4000-8000-000000000001',
          name: 'remote',
          kind: 'otlp-http',
          enabled: true,
          signals: ['logs'],
          endpoint: 'https://otlp.example.test:4318',
        },
      ],
    }),
  };
  await transaction(db => versions.addVersion(id, pipelineVersion, db));
  // A webhook of an older release that has not been converted yet.
  const waiting = await mongoose.connection.db
    .collection('webhooks')
    .insertOne({
      team: team._id,
      service: 'slack',
      name: 'Waiting',
      url: 'https://hooks.slack.com/services/T0/B0/waiting',
    });
  return {
    team,
    owner,
    alertId,
    problem,
    notice,
    invite,
    token,
    audit,
    finished,
    hot,
    secret,
    secretValues,
    secretOwner,
    ownedSecret,
    connection,
    connectionValues,
    reference,
    source,
    sourceValues,
    storedSource,
    tile,
    values,
    provisioned,
    dashboard,
    search,
    savedSearch,
    favorite,
    presetFilter: { ...presetFilter, id: preset.id },
    pipelineVersion,
    versioned: { kind: 'pipeline' as const, id: pipelineVersion.entityId },
    channelIds: [channel.id, waiting.insertedId.toString()],
  };
}
type First = Awaited<ReturnType<typeof firstTeam>>;
type Calls = Record<string, (team: TeamId, first: First) => Promise<unknown>>;

/** Tries the channel and the webhook that is waiting to be converted. */
const eachChannel = async (
  { channelIds }: First,
  call: (id: string) => Promise<unknown>,
) => (await Promise.all(channelIds.map(call))).find(Boolean) ?? null;

const AREAS: Record<
  string,
  {
    functions: Record<string, unknown>;
    calls: Calls;
    /** These store a new record, which must belong to the second team. */
    creates: Calls;
    /** How many records each of those stores, if not one. */
    recordsPerCreate?: number;
  }
> = {
  channels: {
    functions: channels,
    calls: {
      channelExists: (team, first) =>
        eachChannel(first, id => channels.channelExists(team, id)),
      deleteChannel: (team, first) =>
        eachChannel(first, id => channels.deleteChannel(team, id)),
      getChannel: (team, first) =>
        eachChannel(first, id => channels.getChannel(team, id)),
      listChannels: team => channels.listChannels(team),
      readChannel: (team, first) =>
        eachChannel(first, id => channels.readChannel(team, id)),
      updateChannel: async (team, first) =>
        (await eachChannel(first, id =>
          channels.updateChannel(team, id, 1, channelInput),
        )) ??
        eachChannel(first, id =>
          channels.updateChannel(team, id, 0, channelInput),
        ),
    },
    // The same name as the channel of the first team.
    creates: {
      createChannel: team => channels.createChannel(team, channelInput),
    },
    // The channel and its encrypted secret.
    recordsPerCreate: 2,
  },
  notifications: {
    functions: notifications,
    calls: {
      announce: (team, { alertId, notice, problem }) =>
        // It refuses, because these are not problems of this team.
        transaction(db =>
          notifications.announce(
            team,
            alertId,
            notice,
            [problem.id],
            notificationText,
            [],
            now,
            db,
          ),
        ).catch(() => undefined),
      closeNotice: (team, { notice }) =>
        transaction(db =>
          notifications.closeNotice(
            team,
            notice.id,
            'recovery',
            notificationText,
            now,
            db,
          ),
        ),
      closeProblems: (team, { problem }) =>
        transaction(db =>
          notifications.closeProblems(team, [problem.id], 'stopped', now, db),
        ),
      listAlertDeliveries: (team, { alertId }) =>
        notifications.listAlertDeliveries(team, alertId),
      listLastMessages: (team, { notice }) =>
        notifications.listLastMessages(team, [{ ...notice, messageCount: 1 }]),
      listOpenProblems: (team, { alertId }) =>
        notifications.listOpenProblems(team, alertId),
      listUndeliveredAlerts: async team => [
        ...(await notifications.listUndeliveredAlerts(team)),
      ],
      markSeen: (team, { problem }) =>
        transaction(db =>
          notifications.markSeen(team, [problem.id], new Date(), db),
        ),
      remind: (team, { notice }) =>
        transaction(db =>
          notifications.remind(
            team,
            notice.id,
            1,
            notificationText,
            [],
            now,
            db,
          ),
        ),
      takeOver: (team, { alertId, problem }) =>
        // It refuses, because these are not problems of this team.
        transaction(db =>
          notifications.takeOver(
            team,
            alertId,
            { id: newId(), combined: false },
            [problem.id],
            [],
            now,
            db,
          ),
        ).catch(() => undefined),
    },
    // The same alert and group as the open problem of the first team.
    creates: {
      openProblems: (team, { alertId, problem }) =>
        transaction(db =>
          notifications.openProblems(
            team,
            alertId,
            [{ ...problem, id: newId() }],
            db,
          ),
        ),
    },
  },
  teams: {
    functions: teams,
    calls: {
      addUserToTeam: (team, { owner }) =>
        teams.addUserToTeam(team, owner.id, { name: 'Taken' }),
      advanceRoleVersion: team =>
        transaction(db => teams.advanceRoleVersion(team, db)),
      auditExists: team => teams.auditExists(team, { correlationId }),
      countOwners: team => teams.countOwners(team),
      deleteInvite: (team, { invite }) =>
        teams.deleteInvite(team, invite._id.toString()),
      deleteUser: (team, { owner }) =>
        transaction(db => teams.deleteUser(team, owner.id, db)),
      findInviteByEmail: (team, { invite }) =>
        teams.findInviteByEmail(team, invite.email),
      finishAudit: team =>
        teams.finishAudit(team, correlationId, {
          outcome: 'allowed',
          statusCode: 200,
          completedAt: now,
        }),
      finishedAuditExists: (team, { finished }) =>
        teams.finishedAuditExists(team, { correlationId: finished }),
      getTeam: team => teams.getTeam(team),
      getUser: (team, { owner }) => teams.getUser(team, owner.id),
      hasPassword: (team, { owner }) => teams.hasPassword(team, owner.id),
      listAudits: team => teams.listAudits(team, { limit: 10 }),
      listEnrollmentTokens: team => teams.listEnrollmentTokens(team),
      listInvites: team => teams.listInvites(team),
      listUsers: team => teams.listUsers(team),
      markEnrollmentTokenUsed: (team, { token }) =>
        teams.markEnrollmentTokenUsed(team, token._id.toString(), now),
      replaceAccessKey: (team, { owner }) =>
        teams.replaceAccessKey(team, owner.id),
      replaceApiKey: (team, first) =>
        teams.replaceApiKey(
          team,
          {
            expected: first.team.apiKey,
            next: 'taken',
            previousExpiresAt: now,
          },
          now,
        ),
      revokeEnrollmentToken: (team, { token }) =>
        teams.revokeEnrollmentToken(team, token._id.toString(), now),
      setTeamName: team => teams.setTeamName(team, 'Taken'),
      setUserRole: (team, { owner }) =>
        transaction(db => teams.setUserRole(team, owner.id, 'viewer', db)),
      teamExists: team => teams.teamExists(team),
      updateTeamSettings: team =>
        teams.updateTeamSettings(team, { queryTimeout: 1 }),
    },
    creates: {
      addPendingAudit: (team, { audit }) =>
        teams.addPendingAudit(team, {
          ...audit,
          correlationId: 'e0000000-0000-4000-8000-000000000000',
        }),
      createEnrollmentToken: (team, { owner }) =>
        teams.createEnrollmentToken(team, {
          instanceUid: 'b'.repeat(32),
          digest: 'e'.repeat(64),
          prefix: 'prefix',
          expiresAt: new Date(Date.now() + 3_600_000),
          createdBy: owner._id,
        }),
      // The same address as the invitation of the first team.
      createInvite: (team, { invite }) =>
        teams.createInvite(team, { email: invite.email, token: 'other' }),
    },
  },
  dashboards: {
    functions: dashboards,
    calls: {
      dashboardExists: (team, { dashboard }) =>
        dashboards.dashboardExists(team, dashboard.id),
      deleteDashboard: (team, { dashboard }) =>
        dashboards.deleteDashboard(team, dashboard.id),
      findDashboardIds: (team, { dashboard }) =>
        dashboards.findDashboardIds(team, [dashboard.id]),
      getDashboard: (team, { dashboard }) =>
        dashboards.getDashboard(team, dashboard.id),
      getDashboardWithAuthors: (team, { dashboard }) =>
        dashboards.getDashboardWithAuthors(team, dashboard.id),
      listDashboards: team => dashboards.listDashboards(team),
      listDashboardsWithAuthors: team =>
        dashboards.listDashboardsWithAuthors(team),
      listDashboardTags: team => dashboards.listDashboardTags(team),
      replaceDashboardTile: (team, { dashboard, tile }) =>
        dashboards.replaceDashboardTile(team, dashboard.id, tile.id, tile, {
          name: 'Taken',
        }),
      // The right revision, so that only the team keeps it out.
      reviseDashboard: (team, { dashboard }) =>
        dashboards.reviseDashboard(team, dashboard.id, { name: 'Taken' }, 0),
      searchDashboards: (team, { values }) =>
        dashboards.searchDashboards(team, {
          text: values.name,
          tags: values.tags,
          limit: 10,
        }),
      updateDashboard: (team, { dashboard }) =>
        dashboards.updateDashboard(team, dashboard.id, { name: 'Taken' }),
      userDashboardExists: (team, { values }) =>
        dashboards.userDashboardExists(team, values.name),
      countSavedSearches: team => dashboards.countSavedSearches(team),
      deleteSavedSearch: (team, { savedSearch }) =>
        dashboards.deleteSavedSearch(team, savedSearch.id),
      getSavedSearch: (team, { savedSearch }) =>
        dashboards.getSavedSearch(team, savedSearch.id),
      getSavedSearchWithAuthors: (team, { savedSearch }) =>
        dashboards.getSavedSearchWithAuthors(team, savedSearch.id),
      listSavedSearches: team =>
        dashboards.listSavedSearches(team, { offset: 0, limit: 10 }),
      listSavedSearchesWithAuthors: team =>
        dashboards.listSavedSearchesWithAuthors(team),
      listSavedSearchSummaries: team =>
        dashboards.listSavedSearchSummaries(team),
      listSavedSearchTags: team => dashboards.listSavedSearchTags(team),
      updateSavedSearch: (team, { savedSearch, search }) =>
        dashboards.updateSavedSearch(team, savedSearch.id, {
          ...search,
          name: 'Taken',
        }),
      deletePresetFilter: (team, { presetFilter }) =>
        dashboards.deletePresetFilter(
          team,
          presetFilter.presetDashboard,
          presetFilter.id,
        ),
      getPinnedFilter: (team, { source }) =>
        dashboards.getPinnedFilter(team, source),
      listFavorites: (team, { owner }) =>
        dashboards.listFavorites(team, owner.id),
      listPresetFilters: (team, { source, presetFilter }) =>
        dashboards.listPresetFilters(
          team,
          source,
          presetFilter.presetDashboard,
        ),
      removeFavorite: (team, { owner, favorite }) =>
        dashboards.removeFavorite(team, owner.id, favorite),
      updatePresetFilter: (team, { presetFilter }) =>
        dashboards.updatePresetFilter(team, { ...presetFilter, name: 'Taken' }),
    },
    // Each of these stores the same as the first team did.
    creates: {
      addFavorite: (team, { owner, favorite }) =>
        dashboards.addFavorite(team, owner.id, favorite),
      createDashboard: (team, { values }) =>
        dashboards.createDashboard(team, values),
      saveProvisionedDashboard: (team, { provisioned }) =>
        dashboards.saveProvisionedDashboard(team, 'Provisioned', provisioned),
      createSavedSearch: (team, { search }) =>
        dashboards.createSavedSearch(team, search),
      createPresetFilter: (team, { presetFilter }) =>
        dashboards.createPresetFilter(team, presetFilter),
      savePinnedFilter: (team, { source }) =>
        dashboards.savePinnedFilter(team, source, { fields: [], filters: {} }),
    },
  },
  connections: {
    functions: connections,
    calls: {
      addManagedConnection: (team, { connection, connectionValues }) =>
        refused(
          connections.addManagedConnection(
            team,
            connection.id,
            connectionValues,
          ),
          DUPLICATE,
        ),
      connectionExists: (team, { connection }) =>
        connections.connectionExists(team, connection.id),
      deleteConnection: (team, { connection }) =>
        connections.deleteConnection(team, connection.id),
      getConnection: (team, { connection }) =>
        connections.getConnection(team, connection.id),
      getConnectionWithCredential: (team, { connection }) =>
        connections.getConnectionWithCredential(team, connection.id),
      listConnections: team => connections.listConnections(team),
      // The connection as the first team reads it, so that only the team is wrong.
      updateConnection: (team, { connection, connectionValues, reference }) =>
        refused(
          connections.updateConnection(
            team,
            { connection, credential: { ...reference, malformed: false } },
            { ...connectionValues, name: 'Taken' },
          ),
          CONFLICT,
        ),
    },
    creates: {
      createConnection: (team, { connectionValues }) =>
        connections.createConnection(
          team,
          new mongoose.Types.ObjectId(),
          connectionValues,
        ),
    },
  },
  secrets: {
    functions: secrets,
    calls: {
      deleteOwnedSecret: (team, { ownedSecret, secretOwner }) =>
        secrets.deleteOwnedSecret(team, ownedSecret.id, secretOwner.kind),
      deleteSecretsOfOwner: (team, { secretOwner }) =>
        secrets.deleteSecretsOfOwner(team, secretOwner),
      deleteSecret: (team, { secret }) => secrets.deleteSecret(team, secret.id),
      getSecretWithCiphertext: (team, { secret }) =>
        secrets.getSecretWithCiphertext(team, secret.id),
      listSecrets: team => secrets.listSecrets(team),
      listSecretsWithCiphertext: (team, { secret }) =>
        secrets.listSecretsWithCiphertext(team, [secret.id]),
      replaceSecret: (team, { secret, secretValues }) =>
        secrets.replaceSecret(team, secret.id, secretValues),
    },
    creates: {
      // The same name as the secret of the first team.
      createSecret: (team, { secretValues }) =>
        secrets.createSecret(team, secretValues),
    },
  },
  hotStorage: {
    functions: hotStorage,
    calls: {
      getHotStorage: team => hotStorage.getHotStorage(team),
      replaceHotStorage: (team, { hot }) =>
        hotStorage.replaceHotStorage(team, hot, { ...hot, revision: 2 }),
    },
    creates: {
      createHotStorage: (team, { hot }) =>
        hotStorage.createHotStorage(team, { ...hot, teamId: team }),
    },
  },
  sources: {
    functions: sources,
    calls: {
      addManagedSource: (team, { source, sourceValues }) =>
        refused(
          sources.addManagedSource(team, source, sourceValues),
          DUPLICATE,
        ),
      deleteSource: (team, { source }) => sources.deleteSource(team, source),
      getSource: (team, { source }) => sources.getSource(team, source),
      listSources: team => sources.listSources(team),
      // The record as the first team reads it, so that only the team is wrong.
      replaceSource: (team, { storedSource, sourceValues }) =>
        refused(
          sources.replaceSource(team, storedSource, {
            ...sourceValues,
            name: 'Taken',
          }),
          CONFLICT,
        ),
      saveFieldMappings: (team, { storedSource }) =>
        refused(
          sources.saveFieldMappings(team, storedSource, {
            revision: 1,
            mappings: {
              version: 1,
              index: 'taken',
              source: 'ServiceName',
              sourcetype: 'ServiceName',
              _time: 'Timestamp',
              _raw: { column: 'Body', retention: 'verbatim', evidence: 'test' },
            },
            boundTo: {
              connection: storedSource.connection,
              databaseName: storedSource.from.databaseName,
              tableName: storedSource.from.tableName,
              timestampValueExpression: 'Timestamp',
            },
          }),
          CONFLICT,
        ),
    },
    creates: {
      createSource: (team, { sourceValues }) =>
        sources.createSource(team, sourceValues),
    },
  },
  versions: {
    functions: versions,
    calls: {
      countVersionsOff: (team, { versioned }) =>
        versions.countVersionsOff(team, versioned.id, 1),
      getVersion: (team, { versioned }) =>
        versions.getVersion(team, versioned, 1),
      listVersions: (team, { versioned }) =>
        versions.listVersions(team, versioned),
      listVersionsAfter: (team, { versioned }) =>
        versions.listVersionsAfter(team, versioned, new Date(0)),
    },
    creates: {
      // The same record and version as the first team has.
      addVersion: (team, { pipelineVersion }) =>
        transaction(db => versions.addVersion(team, pipelineVersion, db)),
    },
  },
};

/** Run a call that must fail with this error, and return nothing. */
async function refused(call: Promise<unknown>, error: object): Promise<null> {
  await expect(call).rejects.toMatchObject(error);
  return null;
}
const CONFLICT = { name: 'RevisionConflictError' };
// MongoDB's answer when the id is already in use.
const DUPLICATE = { code: 11000 };

const NOTHING = [null, undefined, false, 0];

describe('a second team', () => {
  let second: TeamId;
  let first: First;

  beforeAll(connectDB);
  beforeEach(async () => {
    first = await firstTeam();
    second = toTeamId(new mongoose.Types.ObjectId());
  });
  afterEach(clearDBCollections);
  afterAll(closeDB);

  it('does not hear of a message that did not reach the first team', async () => {
    const { alertId, team } = first;
    await mongoose.connection.db.collection('alerts').insertOne({
      _id: new mongoose.Types.ObjectId(alertId),
      team: team._id,
    });
    // At the time of the message. By today it would have been given up.
    const claim = await claimDelivery(now);
    await finishDelivery(
      claim!,
      { result: 'not_sent', code: 'HTTP_404', retry: false },
      now,
    );
    expect(
      await notifications.listUndeliveredAlerts(toTeamId(team._id)),
    ).toEqual(new Set([alertId]));
    expect(await notifications.listUndeliveredAlerts(second)).toEqual(
      new Set(),
    );
  });

  describe.each(Object.entries(AREAS))('%s', (_area, area) => {
    it('has a case here for every function', () => {
      const functions = Object.entries(area.functions)
        // Errors are classes, and are not called.
        .filter(
          ([name, value]) =>
            typeof value === 'function' && !/Error$/.test(name),
        )
        .map(([name]) => name);
      expect(
        [...Object.keys(area.calls), ...Object.keys(area.creates)].sort(),
      ).toEqual(functions.sort());
    });

    it.each(Object.entries(area.calls))(
      '%s returns nothing and changes nothing',
      async (_name, call) => {
        const before = await everything();
        const result = await call(second, first);
        if (Array.isArray(result)) expect(result).toEqual([]);
        else expect(NOTHING).toContain(result);
        expect(await everything()).toEqual(before);
      },
    );

    it.each(Object.entries(area.creates))(
      '%s only adds a record of the second team',
      async (_name, call) => {
        const before = await everything();
        await call(second, first);
        const after = await everything();
        const added = Object.entries(after).flatMap(([name, records]) => {
          const known = new Set(
            (before[name] ?? []).map((r: StoredRecord) => String(r._id)),
          );
          const isNew = (r: StoredRecord) => !known.has(String(r._id));
          expect(records.filter(r => !isNew(r))).toEqual(before[name] ?? []);
          return records.filter(isNew);
        });
        expect(added.map(r => String(r.team ?? r.teamId))).toEqual(
          Array(area.recordsPerCreate ?? 1).fill(second),
        );
      },
    );
  });
});
