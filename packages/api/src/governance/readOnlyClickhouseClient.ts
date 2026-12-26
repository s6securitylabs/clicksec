import type { DataFormat } from '@clickhouse/client-common';
import type { QueryInputs } from '@hyperdx/common-utils/dist/clickhouse';

import { assertReadOnlySql } from '@/governance/readOnlySql';
import { assertOwnSetting } from '@/governance/readOnlySqlSources';
import { CallerClickhouseClient } from '@/utils/callerClickhouseClient';

/** Client-side read entry points use this class even for legacy Connections
 * whose stored credentials have broader privileges. Storage executors retain
 * their separate, server-owned native clients and admission controls.
 */
export class ReadOnlyClickhouseClient extends CallerClickhouseClient {
  protected override async __query<Format extends DataFormat>(
    input: QueryInputs<Format>,
  ) {
    assertReadOnlySql(input.query);
    for (const name of Object.keys(input.clickhouse_settings ?? {}))
      assertOwnSetting(name);
    return super.__query({
      ...input,
      clickhouse_settings: { ...input.clickhouse_settings, readonly: '2' },
    });
  }
}
