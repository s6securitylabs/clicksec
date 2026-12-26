import {
  getMetadata,
  TableMetadata,
} from '@hyperdx/common-utils/dist/core/metadata';
import { ChartConfigWithDateRange } from '@hyperdx/common-utils/dist/types';
import ms from 'ms';

import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import type { Source } from '@/storage/sources';
import { Api500Error, BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import logger from '@/utils/logger';

import { getConnectionById } from './connection';

const aiMetadataResolutionOutcomes = getCounter(
  'hyperdx.ai.metadata_resolution',
  {
    description:
      'Counts AI metadata storage resolution attempts by bounded outcome.',
  },
);
const recordAIMetadataOutcome = (
  outcome:
    | 'binding_unavailable'
    | 'connection_unavailable'
    | 'query_failed'
    | 'query_succeeded'
    | 'source_quarantined',
) => aiMetadataResolutionOutcomes.add(1, { outcome });

const managedReadError = (
  name: string,
  statusCode: StatusCode.FORBIDDEN | StatusCode.SERVICE_UNAVAILABLE,
) =>
  new BaseError(
    name,
    statusCode,
    true,
    statusCode === StatusCode.FORBIDDEN ? 'Forbidden' : 'Service Unavailable',
  );

export async function getAIMetadata(source: Source) {
  const connectionId = source.connection.toString();
  const teamId = source.team.toString();
  setBusinessContext({ teamId });

  // The binding is one immutable snapshot for the metadata operation. In
  // managed mode, a client-editable Source cannot choose a Connection,
  // database or credential outside the server-owned team mapping.
  let binding;
  try {
    binding = await getClicksecManagedReadBinding(teamId);
  } catch (error) {
    if (!(error instanceof ManagedReadBindingError)) throw error;
    logger.error({ teamId }, 'Managed ClickSec AI metadata read unavailable');
    recordAIMetadataOutcome('binding_unavailable');
    throw managedReadError(
      'Managed ClickSec AI metadata read unavailable',
      StatusCode.SERVICE_UNAVAILABLE,
    );
  }

  if (
    binding &&
    (connectionId !== binding.connectionId ||
      source.from.databaseName !== binding.database)
  ) {
    logger.warn(
      { teamId, connectionId },
      'AI metadata Source is outside the managed ClickSec read',
    );
    recordAIMetadataOutcome('source_quarantined');
    throw managedReadError(
      'AI metadata Source is outside the managed ClickSec read',
      StatusCode.FORBIDDEN,
    );
  }

  const connection = await getConnectionById(
    teamId,
    connectionId,
    binding == null,
  );

  if (connection == null) {
    recordAIMetadataOutcome('connection_unavailable');
    throw new Api500Error('Invalid connection');
  }

  const clickhouseClient = new ReadOnlyClickhouseClient(
    binding
      ? {
          host: binding.host,
          username: binding.username,
          password: binding.password,
          database: binding.database,
          managed: true,
        }
      : {
          host: connection.host,
          username: connection.username,
          password: connection.password,
        },
  );

  const metadata = getMetadata(clickhouseClient);

  const databaseName = source.from.databaseName;
  const tableName = source.from.tableName;

  try {
    const tableMetadata = await metadata.getTableMetadata({
      databaseName,
      tableName,
      connectionId,
    });

    const allFields = await metadata.getAllFields({
      databaseName,
      tableName,
      connectionId,
    });

    // TODO: Dedup with DBSearchPageFilters.tsx logic
    allFields.sort((a, b) => {
      // Prioritize primary keys
      // TODO: Support JSON
      const aPath = mergePath(a.path, []);
      const bPath = mergePath(b.path, []);
      if (isFieldPrimary(tableMetadata, aPath)) {
        return -1; // TODO: Check sort order
      } else if (isFieldPrimary(tableMetadata, bPath)) {
        return 1;
      }

      //First show low cardinality fields
      const isLowCardinality = (type: string) =>
        type.includes('LowCardinality');
      return isLowCardinality(a.type) && !isLowCardinality(b.type) ? -1 : 1;
    });

    const allFieldsWithKeys = allFields.map(f => {
      return {
        ...f,
        key: mergePath(f.path),
      };
    });
    const keysToFetch = allFieldsWithKeys.slice(0, 30);
    const cc: ChartConfigWithDateRange = {
      select: '',
      from: {
        databaseName,
        tableName,
      },
      connection: connectionId,
      where: '',
      groupBy: '',
      timestampValueExpression: source.timestampValueExpression,
      dateRange: [new Date(Date.now() - ms('60m')), new Date()],
    };
    const keyValues = await metadata.getKeyValues({
      chartConfig: cc,
      keys: keysToFetch.map(f => f.key),
      source,
    });

    recordAIMetadataOutcome('query_succeeded');
    return {
      allFields,
      allFieldsWithKeys,
      keyValues,
    };
  } catch (error) {
    recordAIMetadataOutcome('query_failed');
    throw error;
  }
}

// TODO: Dedup from DBSearchPageFilters
function isFieldPrimary(tableMetadata: TableMetadata | undefined, key: string) {
  return tableMetadata?.primary_key?.includes(key);
}

// TODO: Dedup w/ app/src/utils.ts
// Date formatting
const mergePath = (path: string[], jsonColumns: string[] = []) => {
  const [key, ...rest] = path;
  if (rest.length === 0) {
    return key;
  }
  return jsonColumns.includes(key)
    ? `${key}.${rest
        .map(v =>
          v
            .split('.')
            .map(v => (v.startsWith('`') && v.endsWith('`') ? v : `\`${v}\``))
            .join('.'),
        )
        .join('.')}`
    : `${key}['${rest.join("']['")}']`;
};
