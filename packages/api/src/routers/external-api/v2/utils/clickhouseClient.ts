import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { getConnectionById } from '@/controllers/connection';
import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

export type ExternalApiManagedReadErrorCode =
  | 'MANAGED_READ_UNAVAILABLE'
  | 'UNBOUND_CONNECTION'
  | 'SOURCE_DATABASE_MISMATCH'
  | 'CONNECTION_NOT_FOUND';

export type ExternalApiClickhouseClientResolution =
  | {
      ok: true;
      client: ClickhouseClient;
      connection: NonNullable<Awaited<ReturnType<typeof getConnectionById>>>;
    }
  | {
      ok: false;
      code: ExternalApiManagedReadErrorCode;
      status: 403 | 404 | 503;
      message: string;
    };

const refused = (
  code: ExternalApiManagedReadErrorCode,
  status: 403 | 404 | 503,
  message: string,
): ExternalApiClickhouseClientResolution => ({
  ok: false,
  code,
  status,
  message,
});

/** Resolve an External API reader without selecting client-owned credentials
 * in managed mode. Old Sources remain quarantined until their database matches
 * the server-owned team binding.
 */
export async function resolveExternalApiClickhouseClient({
  teamId,
  connectionId,
  sourceDatabase,
  requestTimeout,
}: {
  teamId: string;
  connectionId: string;
  sourceDatabase: string;
  requestTimeout?: number;
}): Promise<ExternalApiClickhouseClientResolution> {
  let binding;
  try {
    binding = await getClicksecManagedReadBinding(teamId);
  } catch (error) {
    if (!(error instanceof ManagedReadBindingError)) throw error;
    return refused(
      'MANAGED_READ_UNAVAILABLE',
      503,
      'Managed ClickSec read unavailable',
    );
  }

  if (binding && connectionId !== binding.connectionId) {
    return refused(
      'UNBOUND_CONNECTION',
      403,
      'Connection is not the managed ClickSec read',
    );
  }
  if (binding && sourceDatabase !== binding.database) {
    return refused(
      'SOURCE_DATABASE_MISMATCH',
      403,
      'Source is not bound to the managed ClickSec database',
    );
  }

  const connection = await getConnectionById(
    teamId,
    connectionId,
    binding == null,
  );
  if (!connection) {
    return refused('CONNECTION_NOT_FOUND', 404, 'Connection not found');
  }

  return {
    ok: true,
    connection,
    client: new ReadOnlyClickhouseClient({
      host: binding?.host ?? connection.host,
      username: binding?.username ?? connection.username,
      password: binding?.password ?? connection.password,
      ...(binding ? { database: binding.database, managed: true } : {}),
      ...(requestTimeout == null ? {} : { requestTimeout }),
    }),
  };
}
