import { WebhookService } from '@hyperdx/common-utils/dist/types';

import * as config from '@/config';
import { getLoggedInAgent, getServer } from '@/fixtures';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import { createTestWebhook } from '@/testSupport/webhooks';

export async function detectionWorkspaceFixture(
  server: ReturnType<typeof getServer>,
) {
  const { agent, team, user } = await getLoggedInAgent(server);
  const connection = await Connection.create({
    team: team._id,
    name: 'Owned source',
    host: config.CLICKHOUSE_HOST,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
  });
  const source = await Source.create({
    kind: 'log',
    team: team._id,
    name: 'Security logs',
    connection: connection.id,
    from: { databaseName: 'default', tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
  });
  const savedSearch = await SavedSearch.create({
    team: team._id,
    source: source._id,
    name: 'Denied operations',
    where: "ServiceName = 'denied'",
    whereLanguage: 'sql',
  });
  await createTestWebhook({
    team: team._id,
    name: 'Security response',
    service: WebhookService.Generic,
    url: 'https://receiver.example.invalid/secret-token',
    headers: { authorization: 'secret-header' },
    body: 'secret-body',
  });
  const draft = {
    name: 'Denied activity',
    savedSearchId: savedSearch.id,
    source: 'saved_search',
    interval: '1m',
    threshold: 2,
    thresholdType: 'above',
    channel: { type: null },
  };
  return { agent, team, user, draft, savedSearch };
}
