import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { getConnectionById } from '@/controllers/connection';
import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import type { McpErrorResult } from '@/mcp/utils/errors';
import { mcpServerError, mcpUserError } from '@/mcp/utils/errors';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

export type ResolvedMcpClickhouseClient =
  | {
      ok: true;
      client: ClickhouseClient;
    }
  | {
      ok: false;
      reason:
        | 'managed_read_unavailable'
        | 'unbound_connection'
        | 'source_database_mismatch'
        | 'connection_not_found';
      error: McpErrorResult;
    };

/**
 * Resolve one MCP ClickHouse reader without letting authenticated clients pick
 * credentials in managed mode. A Source database is part of the server-owned
 * mapping too: old or uncertain Sources remain unusable until an operator has
 * bound them to the team's verified database. Callers must pass null explicitly
 * for a raw-SQL operation that has no Source.
 */
export async function resolveMcpClickhouseClient({
  teamId,
  connectionId,
  sourceDatabase,
  requestTimeout,
}: {
  teamId: string;
  connectionId: string;
  sourceDatabase: string | null;
  requestTimeout?: number;
}): Promise<ResolvedMcpClickhouseClient> {
  let binding;
  try {
    binding = await getClicksecManagedReadBinding(teamId);
  } catch (error) {
    if (!(error instanceof ManagedReadBindingError)) throw error;
    return {
      ok: false,
      reason: 'managed_read_unavailable',
      error: mcpServerError('Managed ClickSec read unavailable'),
    };
  }

  if (binding && connectionId !== binding.connectionId) {
    return {
      ok: false,
      reason: 'unbound_connection',
      error: mcpUserError('Connection is not the managed ClickSec read'),
    };
  }
  if (
    binding &&
    sourceDatabase !== null &&
    sourceDatabase !== binding.database
  ) {
    return {
      ok: false,
      reason: 'source_database_mismatch',
      error: mcpUserError(
        'Source is not bound to the managed ClickSec database',
      ),
    };
  }

  const connection = await getConnectionById(
    teamId,
    connectionId,
    binding == null,
  );
  if (!connection) {
    return {
      ok: false,
      reason: 'connection_not_found',
      error: mcpUserError('Connection not found'),
    };
  }

  return {
    ok: true,
    client: new ReadOnlyClickhouseClient({
      host: binding?.host ?? connection.host,
      username: binding?.username ?? connection.username,
      password: binding?.password ?? connection.password,
      ...(binding ? { database: binding.database, managed: true } : {}),
      ...(requestTimeout == null ? {} : { requestTimeout }),
    }),
  };
}
