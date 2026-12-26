import { createHash } from 'crypto';

import * as config from '@/config';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import Team from '@/models/team';
import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

export async function correlationReadFixture() {
  const team = await Team.create({ name: 'Finite correlation' });
  const connection = await Connection.create({
    team: team._id,
    name: 'Owned native logs',
    host: config.CLICKHOUSE_HOST,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
  });
  const source = await Source.create({
    kind: 'log',
    team: team._id,
    name: 'Security events',
    connection: connection.id,
    from: {
      databaseName: 'default',
      tableName: 'otel_logs',
      clicksecExactRead: 'event-id-v1',
    },
    timestampValueExpression: 'Timestamp',
  });
  const savedSearch = await SavedSearch.create({
    team: team._id,
    source: source._id,
    name: 'First stage',
    where: "Body = 'failed-login'",
    whereLanguage: 'sql',
  });
  const to = new Date(Math.floor(Date.now() / 60000) * 60000 - 60000);
  const from = new Date(to.getTime() - 60000);
  const client = await new DefaultAlertProvider().getClickHouseClient(
    connection,
  );
  const rule = {
    shape: 'ordered-pair.v1' as const,
    withinMinutes: 1,
    entityExpression: "LogAttributes['user.id']",
    secondWhere: "Body = 'admin-export'",
    secondWhereLanguage: 'sql' as const,
  };
  const row = (
    id: string,
    body: string,
    offset: number,
    entity = 'alice',
    owner = team.id,
  ) => ({
    Timestamp: new Date(from.getTime() + offset),
    Body: body,
    LogAttributes: {
      'clicksec.event_id': createHash('sha256').update(id).digest('hex'),
      'clicksec.event_id_version': 'clicksec.event-id.v1',
      'clicksec.team_id': owner,
      'user.id': entity,
    },
  });
  const read = () =>
    queryCorrelationCounts({
      teamId: team.id,
      source,
      savedSearch,
      correlation: rule,
      dateRange: [from, to],
      intervalMinutes: 1,
      client,
      connectionId: connection.id,
    });
  return {
    row,
    read,
    rule,
    from,
    to,
    team,
    source,
    savedSearch,
    client,
    connection,
  };
}
