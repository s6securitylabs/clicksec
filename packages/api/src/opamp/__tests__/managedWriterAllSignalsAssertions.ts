import { isDeepStrictEqual } from 'node:util';

import type { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { rawQuery } from '@/opamp/__tests__/managedWriterBindingIntFixture';
import type {
  ManagedWriterAccount,
  ManagedWriterCollector,
} from '@/opamp/__tests__/managedWriterCollectorFixture';
import {
  expectedManagedWriterSignalMarkers,
  managedWriterMarkerPrefix,
  managedWriterSignalPayloads,
  managedWriterSignalTables,
  postManagedWriterSignal,
  readManagedWriterSignalMarkers,
} from '@/opamp/__tests__/managedWriterSignalFixture';
import { waitFor } from '@/routers/api/__tests__/pipelineLifecycleE3TestHelpers';

type NativeClient = ReturnType<typeof createNativeClient>;

export const waitForManagedWriterSignalSchemas = (admin: NativeClient) =>
  waitFor('default signal schemas', async () => {
    const result = await admin.query({
      query: `SELECT count() AS count FROM system.tables WHERE database = 'default' AND name IN (${managedWriterSignalTables
        .map(({ table }) => `'${table}'`)
        .join(',')})`,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ count: string }>();
    return Number(rows[0]?.count) === managedWriterSignalTables.length
      ? true
      : undefined;
  });

export const waitForManagedWriterSignalBoundaries = ({
  collectors,
  markerPrefix = 'wrong-team',
  teamApiKeys,
  teamIds,
}: {
  collectors: [ManagedWriterCollector, ManagedWriterCollector];
  markerPrefix?: string;
  teamApiKeys: [string, string];
  teamIds: [string, string];
}) => {
  const postWhenReachable = (
    collector: ManagedWriterCollector,
    token: string,
    prefix: string,
    foreignTeamId: string,
  ) =>
    Promise.all(
      managedWriterSignalPayloads(prefix, foreignTeamId).map((signal, index) =>
        waitFor(`cross-team ${signal.signal} ${index} response`, async () => {
          try {
            return await postManagedWriterSignal(collector.port, token, signal);
          } catch {
            return undefined;
          }
        }),
      ),
    );
  return Promise.all([
    postWhenReachable(
      collectors[0],
      teamApiKeys[1],
      `${markerPrefix}-a`,
      teamIds[0],
    ),
    postWhenReachable(
      collectors[1],
      teamApiKeys[0],
      `${markerPrefix}-b`,
      teamIds[1],
    ),
  ]);
};

export const waitForManagedWriterSignalRows = (
  admin: NativeClient,
  databases: readonly string[],
  prefixes: readonly (readonly string[])[],
) => {
  const expected = prefixes.map(teamPrefixes =>
    expectedManagedWriterSignalMarkers(...teamPrefixes),
  );
  const readRows = () =>
    Promise.all(
      databases.map(database =>
        readManagedWriterSignalMarkers(admin, database),
      ),
    );
  return waitFor('team-specific all-signal inserts', async () => {
    const rows = await readRows();
    return isDeepStrictEqual(rows, expected) ? rows : undefined;
  })
    .then(async rows => {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      expect(await readRows()).toEqual(expected);
      return rows;
    })
    .catch(async error => {
      throw new AggregateError(
        [error],
        `all-signal marker mismatch: ${JSON.stringify(await readRows())}`,
      );
    });
};

export const expectManagedWriterSignalStorageDenials = async (
  writers: [ManagedWriterAccount, ManagedWriterAccount],
) => {
  const expectDenials = async (
    writer: ManagedWriterAccount,
    foreignWriter: ManagedWriterAccount,
    sourceLabel: string,
  ) => {
    for (const { column, table } of managedWriterSignalTables) {
      const foreignInsert = await rawQuery(
        writer.username,
        writer.password,
        `INSERT INTO ${foreignWriter.database}.${table} (${column}) VALUES ('${managedWriterMarkerPrefix}foreign-${sourceLabel}-${table}')`,
      );
      expect(foreignInsert.status).toBeGreaterThanOrEqual(400);
      expect(foreignInsert.body).toMatch(/Code: 497\b/u);

      const ownRead = await rawQuery(
        writer.username,
        writer.password,
        `SELECT ${column} FROM ${writer.database}.${table}`,
      );
      expect(ownRead.status).toBeGreaterThanOrEqual(400);
      expect(ownRead.body).toMatch(/Code: 497\b/u);
    }
  };

  await expectDenials(writers[0], writers[1], '0');
  await expectDenials(writers[1], writers[0], '1');
};
