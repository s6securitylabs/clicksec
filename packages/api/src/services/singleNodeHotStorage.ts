import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import SqlString from 'sqlstring';
import { z } from 'zod';

import { hasHotTableTtl } from '@/governance/hotTableTtl';
import { parsePipelineDefinition } from '@/pipelines/schema';
import {
  getPipelineCryptoRuntime,
  type PipelineCryptoRuntime,
  withPipelineSecretMutation,
} from '@/pipelines/secrets';
import { evaluationPreviewEnabled } from '@/services/evaluationPreview';
import { ensureManagedMetadata } from '@/services/provisioning/managedMetadata';
import { managedProvisioningDefaultLimits } from '@/services/provisioning/managedProvisioningConfig';
import {
  managedHotTables,
  managedSchemaStatements,
} from '@/services/provisioning/managedSchema';
import {
  assertSupportedCollection,
  singleNodeCollectionEnabled,
} from '@/services/singleNodeCollection';
import {
  coreCredentials,
  coreProfile,
  type CoreStorage,
  coreStorage,
} from '@/services/singleNodeHotContract';
import { toTeamId } from '@/storage/core';
import {
  createHotStorage,
  getHotStorage,
  replaceHotStorage,
} from '@/storage/hotStorage';
import { listTeamsWithHotStorage } from '@/storage/hotStorage/allTeams';
import {
  createSecret,
  getSecretWithCiphertext,
} from '@/storage/pipelineSecrets';
import { BaseError, StatusCode } from '@/utils/errors';

export function coreUnavailable(): never {
  throw new BaseError(
    'Core storage unavailable',
    StatusCode.SERVICE_UNAVAILABLE,
    true,
    'Original supported storage capability could not be verified',
  );
}

export function coreBootstrap() {
  if (
    !coreProfile() ||
    process.env.CLICKSEC_CORE_STORAGE_CONTRACT !== 'single-node-hot-v1' ||
    !/^[a-f0-9]{32}$/.test(process.env.CLICKSEC_INSTALLATION_ID ?? '') ||
    !/^[a-f0-9]{64}$/.test(process.env.CLICKSEC_CORE_BOOTSTRAP_PASSWORD ?? '')
  )
    return coreUnavailable();
  return {
    installationId: process.env.CLICKSEC_INSTALLATION_ID!,
    password: process.env.CLICKSEC_CORE_BOOTSTRAP_PASSWORD!,
  };
}

export async function withCoreAdmin<T>(
  work: (client: ReturnType<typeof createNativeClient>) => Promise<T>,
) {
  const { password } = coreBootstrap();
  const client = createNativeClient({
    url: 'http://ch-server:8123',
    username: 'clicksec_bootstrap',
    password,
    log: { level: 127 },
    request_timeout: 35000,
  });
  try {
    return await work(client);
  } catch {
    return coreUnavailable();
  } finally {
    await client.close();
  }
}

// This profile admits a fresh, isolated core state namespace only. Unknown
// inventory and any retained advanced operation remain refusals, never deletion.
const forbiddenCollections = [
  'pipelines',
  'nativearchivemanifests',
  'nativearchiveproviderbindings',
  'nativearchiveproducerintents',
  'lakeexportmanifests',
  'pipelinelifecycleoperations',
  'archiveexpiryjobs',
  'hotretentionjobs',
  'storagepolicies',
];
export async function assertCoreInventory(
  teamId?: string,
  session?: mongoose.ClientSession,
) {
  for (const collection of forbiddenCollections) {
    const owner = teamId
      ? { $or: [{ team: new mongoose.Types.ObjectId(teamId) }, { teamId }] }
      : {};
    const filter =
      collection === 'pipelines' && evaluationPreviewEnabled()
        ? {
            $and: [
              owner,
              {
                $or: [
                  { evaluationPreviewDraft: { $ne: true } },
                  {
                    enabled: {
                      $nin: singleNodeCollectionEnabled()
                        ? [false, true]
                        : [false],
                    },
                  },
                  { 'target.role': { $ne: 'edge' } },
                  { nativeUsagePlanNonce: { $exists: true } },
                  { nativeRetainedSourceProfile: { $exists: true } },
                ],
              },
            ],
          }
        : owner;
    if (
      await mongoose.connection.collection(collection).findOne(filter, {
        projection: { _id: 1 },
        maxTimeMS: 5000,
        ...(session ? { session } : { readConcern: { level: 'majority' } }),
      })
    )
      coreUnavailable();
    if (collection === 'pipelines' && singleNodeCollectionEnabled()) {
      const active = await mongoose.connection
        .collection(collection)
        .find(
          { $and: [owner, { enabled: true }] },
          {
            maxTimeMS: 5000,
            ...(session
              ? { session }
              : { readConcern: { level: 'majority' as const } }),
          },
        )
        .limit(2)
        .toArray();
      if (active.length > 1 && teamId != null) coreUnavailable();
      // Global startup may contain one active input for each of many teams.
      const teams = new Set<string>();
      const validate = (document: Record<string, unknown>) => {
        try {
          const definition = Object.fromEntries(
            [
              'schemaVersion',
              'version',
              'name',
              'enabled',
              'target',
              'sources',
              'processors',
              'routes',
              'destinations',
            ].map(key => [key, document[key]]),
          );
          assertSupportedCollection(parsePipelineDefinition(definition));
          const ownerId = String(document.team);
          if (teams.has(ownerId)) coreUnavailable();
          teams.add(ownerId);
        } catch {
          coreUnavailable();
        }
      };
      if (teamId != null) active.forEach(validate);
      else {
        const cursor = mongoose.connection.collection(collection).find(
          { enabled: true },
          {
            maxTimeMS: 5000,
            ...(session
              ? { session }
              : { readConcern: { level: 'majority' as const } }),
          },
        );
        for await (const document of cursor) validate(document);
      }
    }
  }
}

export async function readCoreStorage(
  teamId: string,
  session?: mongoose.ClientSession,
) {
  z.string()
    .regex(/^[a-f0-9]{24}$/)
    .parse(teamId);
  const bootstrap = coreBootstrap();
  const stored = await getHotStorage(toTeamId(teamId), session);
  if (!stored) return coreUnavailable();
  const value = coreStorage.parse(stored);
  if (
    value.installationId !== bootstrap.installationId ||
    value.teamId !== teamId
  )
    coreUnavailable();
  await assertCoreInventory(teamId, session);
  return value;
}

export async function saveCoreStorage(
  previous: CoreStorage,
  next: CoreStorage,
  session?: mongoose.ClientSession,
) {
  next.revision = previous.revision + 1;
  const checked = coreStorage.parse(next);
  if (
    !(await replaceHotStorage(
      toTeamId(previous.teamId),
      previous,
      checked,
      session,
    ))
  )
    throw new BaseError(
      'Storage changed',
      StatusCode.CONFLICT,
      true,
      'Core storage changed; read its current version',
    );
  return checked;
}

export async function observeCorePhysical(value: CoreStorage) {
  return withCoreAdmin(async client => {
    const databases = await (
      await client.query({
        query:
          'SELECT toString(uuid) AS uuid, engine FROM system.databases WHERE name={database:String}',
        query_params: { database: value.database },
        format: 'JSONEachRow',
      })
    ).json<{ uuid: string; engine: string }>();
    if (
      databases.length !== 1 ||
      databases[0]?.uuid !== value.databaseUuid ||
      databases[0]?.engine !== 'Atomic'
    )
      coreUnavailable();
    const rows = await (
      await client.query({
        query: `SELECT t.name, toString(t.uuid) AS uuid, t.engine, t.create_table_query,
        c.type, c.default_kind, c.default_expression FROM system.tables t
        LEFT JOIN system.columns c ON t.database=c.database AND t.name=c.table AND c.name='__clicksec_received_at'
        WHERE t.database={database:String} ORDER BY t.name LIMIT 9`,
        query_params: { database: value.database },
        format: 'JSONEachRow',
      })
    ).json<{
      name: string;
      uuid: string;
      engine: string;
      create_table_query: string;
      type: string;
      default_kind: string;
      default_expression: string;
    }>();
    if (
      rows.length !== 8 ||
      rows.some(
        row =>
          !value.tables.some(
            table => table.name === row.name && table.uuid === row.uuid,
          ) ||
          !['MergeTree', 'ReplacingMergeTree'].includes(row.engine) ||
          hasHotTableTtl(row.create_table_query) ||
          row.type !== 'DateTime64(9)' ||
          row.default_kind !== 'MATERIALIZED' ||
          row.default_expression.replaceAll(/\s/g, '') !== 'now64(9)',
      )
    )
      coreUnavailable();
    return rows;
  });
}

// Only pending identical decrypts are shared. All capability, physical, secret
// ownership and key-state checks still run for every caller before admission.
// Completed credentials are never retained here; the original CLI cap remains.
const pendingCoreCredentials = new WeakMap<
  PipelineCryptoRuntime,
  Map<string, Promise<z.infer<typeof coreCredentials>>>
>();

async function credentials(value: CoreStorage) {
  const secret = await getSecretWithCiphertext(
    toTeamId(value.teamId),
    value.secretId,
  );
  const owner =
    secret &&
    z
      .strictObject({
        kind: z.literal('single-node-hot-credentials'),
        capabilityId: z.string().uuid(),
      })
      .parse(secret.owner);
  if (
    !secret ||
    !owner ||
    owner.capabilityId !== value.capabilityId ||
    !Buffer.isBuffer(secret.ciphertext) ||
    secret.ciphertext.length < 1 ||
    secret.ciphertext.length > 16384 ||
    !Number.isSafeInteger(secret.version) ||
    secret.version < 1
  )
    return coreUnavailable();
  const runtime = getPipelineCryptoRuntime();
  const { age, keys } = runtime;
  const key = await keys.getKey(secret.keyId);
  if (
    key.kind !== 'recipient' ||
    !['active', 'pending', 'retired'].includes(key.state) ||
    key.revokedAt !== undefined
  )
    coreUnavailable();
  let pending = pendingCoreCredentials.get(runtime);
  if (!pending) {
    pending = new Map();
    pendingCoreCredentials.set(runtime, pending);
  }
  const identity = JSON.stringify([
    value.teamId,
    value.capabilityId,
    value.secretId,
    secret.keyId,
    secret.version,
    key.privatePath,
    createHash('sha256').update(secret.ciphertext).digest('hex'),
  ]);
  const existing = pending.get(identity);
  if (existing) return existing;
  if (pending.size >= 4) return coreUnavailable();
  const entries = pending;
  // Schedule after map admission, including synchronous adapter failures, so
  // every settlement removes the entry without an orphan rejected promise.
  const operation = Promise.resolve().then(async () => {
    let plaintext: Buffer | undefined;
    try {
      plaintext = await age.decrypt(secret.ciphertext, key.privatePath);
      if (plaintext.length > 4096) coreUnavailable();
      const parsed = coreCredentials.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)),
      );
      for (const kind of ['reader', 'writer'] as const)
        if (
          parsed[kind].username !==
          `core_${value.capabilityId.replaceAll('-', '')}_${kind}`
        )
          coreUnavailable();
      return parsed;
    } finally {
      plaintext?.fill(0);
      entries.delete(identity);
    }
  });
  entries.set(identity, operation);
  return operation;
}

export async function getCoreReadBinding(teamId: string) {
  const value = await readCoreStorage(teamId);
  if (value.phase !== 'ready') coreUnavailable();
  await observeCorePhysical(value);
  return {
    teamId,
    connectionId: value.connectionId,
    database: value.database,
    host: value.host,
    ...(await credentials(value)).reader,
  };
}
export async function getCoreWriterBinding(teamId: string) {
  const value = await readCoreStorage(teamId);
  if (value.phase !== 'ready') coreUnavailable();
  await observeCorePhysical(value);
  return {
    teamId,
    database: value.database,
    endpoint: value.endpoint,
    ...(await credentials(value)).writer,
    coreLogIdentity: 'clicksec.core-log-id.v1' as const,
  };
}

export async function ensureCoreStorage(teamId: string) {
  return withPipelineSecretMutation(async () => {
    const { installationId } = coreBootstrap();
    z.string()
      .regex(/^[a-f0-9]{24}$/)
      .parse(teamId);
    await assertCoreInventory(teamId);
    let stored = await getHotStorage(toTeamId(teamId));
    if (!stored) {
      // IDs and encrypted credentials are acknowledged before any external
      // effect. Recovery reuses this intent, including every physical UUID.
      const capabilityId = randomUUID(),
        secretId = new mongoose.Types.ObjectId();
      const value: CoreStorage = {
        contract: 'single-node-hot-v1',
        installationId,
        capabilityId,
        teamId,
        revision: 1,
        phase: 'pending',
        database: `clicksec_${teamId}_${randomBytes(8).toString('hex')}`,
        databaseUuid: randomUUID(),
        host: 'http://ch-server:8123',
        endpoint: 'tcp://ch-server:9000',
        connectionId: new mongoose.Types.ObjectId().toHexString(),
        sourceIds: {
          logs: new mongoose.Types.ObjectId().toHexString(),
          traces: new mongoose.Types.ObjectId().toHexString(),
          metrics: new mongoose.Types.ObjectId().toHexString(),
          sessions: new mongoose.Types.ObjectId().toHexString(),
        },
        secretId: secretId.toHexString(),
        tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
        policy: { version: 1, retentionSeconds: 2592000, holds: [] },
        history: [],
        audit: [],
      };
      const principals = Object.fromEntries(
        ['reader', 'writer'].map(kind => [
          kind,
          {
            username: `core_${capabilityId.replaceAll('-', '')}_${kind}`,
            password: randomBytes(32).toString('hex'),
          },
        ]),
      );
      const { age, keys } = getPipelineCryptoRuntime(),
        key = await keys.getActiveRecipient();
      if (
        key.kind !== 'recipient' ||
        key.state !== 'active' ||
        key.revokedAt !== undefined
      )
        coreUnavailable();
      const plaintext = Buffer.from(
        JSON.stringify(coreCredentials.parse(principals)),
      );
      try {
        const ciphertext = await age.encrypt(plaintext, key.publicPath);
        await createSecret(toTeamId(teamId), {
          id: secretId,
          name: `core-storage-${capabilityId}`,
          ciphertext,
          keyId: key.id,
          owner: { kind: 'single-node-hot-credentials', capabilityId },
        });
        await createHotStorage(toTeamId(teamId), coreStorage.parse(value));
      } finally {
        plaintext.fill(0);
      }
      stored = await getHotStorage(toTeamId(teamId));
    }
    if (!stored) coreUnavailable();
    const value = await readCoreStorage(teamId);
    if (value.phase === 'ready') {
      await observeCorePhysical(value);
      return;
    }
    const principals = await credentials(value);
    await withCoreAdmin(async client => {
      await client.command({
        query: `CREATE DATABASE IF NOT EXISTS ${value.database} UUID ${SqlString.escape(value.databaseUuid)} ENGINE=Atomic`,
      });
      const database = await (
        await client.query({
          query:
            'SELECT toString(uuid) AS uuid FROM system.databases WHERE name={database:String}',
          query_params: { database: value.database },
          format: 'JSONEachRow',
        })
      ).json<{ uuid: string }>();
      if (database.length !== 1 || database[0]?.uuid !== value.databaseUuid)
        coreUnavailable();
      for (let query of await managedSchemaStatements(
        '/etc/clicksec/schema/seed',
        value.database,
      )) {
        query = query.replace(
          /^(CREATE TABLE IF NOT EXISTS [A-Za-z0-9_]+\.)([A-Za-z0-9_]+)/,
          (match, prefix: string, table: string) => {
            const pin = value.tables.find(item => item.name === table);
            if (!pin) return coreUnavailable();
            return `${prefix}${table} UUID ${SqlString.escape(pin.uuid)}`;
          },
        );
        await client.command({ query });
      }
      const limits = managedProvisioningDefaultLimits;
      for (const kind of ['reader', 'writer'] as const) {
        const principal = principals[kind];
        await client.command({
          query: `CREATE USER IF NOT EXISTS ${principal.username} IDENTIFIED WITH sha256_password BY ${SqlString.escape(principal.password)} DEFAULT DATABASE ${value.database} DEFAULT ROLE NONE GRANTEES NONE SETTINGS readonly=${kind === 'reader' ? 2 : 0} READONLY, insert_allow_materialized_columns=0 READONLY, max_memory_usage=${limits.maxMemoryBytes} MAX ${limits.maxMemoryBytes}, max_execution_time=30 MAX 30, max_threads=2 MAX 2, max_result_rows=100000 MAX 100000`,
        });
        for (const table of managedHotTables)
          await client.command({
            query: `GRANT ${kind === 'reader' ? 'SELECT' : 'INSERT'} ON ${value.database}.${table} TO ${principal.username}`,
          });
        if (kind === 'reader') {
          await client.command({
            query: `GRANT SHOW COLUMNS ON system.tables TO ${principal.username}`,
          });
          await client.command({
            query: `GRANT SELECT ON system.data_skipping_indices TO ${principal.username}`,
          });
          await client.command({
            query: `GRANT SELECT(name,database,table,active,min_time,max_time) ON system.parts TO ${principal.username}`,
          });
        }
        const probe = createNativeClient({
          url: value.host,
          ...principal,
          log: { level: 127 },
        });
        try {
          await (
            await probe.query({ query: 'SELECT 1', format: 'JSONEachRow' })
          ).json();
        } finally {
          await probe.close();
        }
      }
    });
    await observeCorePhysical(value);
    // Metadata helper is purely core hot Source/Connection presentation. It
    // creates no native/archive capabilities or privileged public credentials.
    await ensureManagedMetadata({ ...value, retired: [] });
    const next = structuredClone(value);
    next.phase = 'ready';
    await saveCoreStorage(value, next);
  });
}

export async function initializeCoreStorage() {
  if (!coreProfile()) return;
  coreBootstrap();
  await assertCoreInventory();
  for (const team of await listTeamsWithHotStorage())
    await ensureCoreStorage(team);
}
