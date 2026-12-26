import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

export const LAKE_USER_MISSING =
  'The lake reader or the restore from the archive is switched on, but CLICKSEC_LAKE_CLICKHOUSE_PASSWORD is not set, so it cannot read the object storage.';

export const EXPORT_USER_TOO_WEAK =
  'The archive export is switched on, but its ClickHouse user may not make users, so no export will work. See docs/clicksec/native-archive.md.';

/** The two features sign in to ClickHouse as a user of their own. */
export const lakeUserMissing = (environment = process.env) =>
  (environment.CLICKSEC_LAKE_READER_ENABLED === 'true' ||
    environment.CLICKSEC_REPLAY_WORKER_ENABLED === 'true') &&
  !environment.CLICKSEC_LAKE_CLICKHOUSE_PASSWORD;

/** Every export makes a ClickHouse user of its own. False when ClickHouse does
 * not answer yet: then we do not know. */
export async function exportUserTooWeak(
  configuration: ProductionLakeConfiguration,
) {
  const client = createNativeClient({
    url: configuration.clickhouseUrl,
    username: configuration.clickhouseUser,
    password: configuration.clickhousePassword,
    request_timeout: 10_000,
    application: 'clicksec-archive-export',
  });
  try {
    const { stream } = await client.exec({
      query: 'CHECK GRANT CREATE USER ON *.*',
    });
    let answer = '';
    for await (const chunk of stream) answer += String(chunk);
    return answer.trim() === '0';
  } catch {
    return false;
  } finally {
    await client.close();
  }
}
