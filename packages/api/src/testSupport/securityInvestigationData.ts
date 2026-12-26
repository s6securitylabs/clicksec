import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import Pipeline from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import { setupTeamDefaults } from '@/setupDefaults';
import { processAlert } from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { sendQueued } from '@/testSupport/sendQueued';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const scopeSchema = z.strictObject({ teamId: objectId, pipelineId: objectId });
type Scope = z.infer<typeof scopeSchema>;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const service = 'security-investigation';
const hotBody = 'Owned aliased security event';
const filteredBody = 'Excluded INFO security event';
const spanName = 'Owned related security span';
const unrelatedSpanName = 'Unrelated security span';
const select = "Timestamp, Body, LogAttributes['user.id'] AS actor, TraceId";
const filters = [{ type: 'sql', condition: "SeverityText = 'WARN'" }];

async function ownedTenant(input: Scope) {
  const scope = scopeSchema.parse(input);
  if (!(await Pipeline.exists({ _id: scope.pipelineId, team: scope.teamId })))
    throw new Error('Owned security fixture pipeline unavailable');
  const tenant = await getManagedTenantBinding(scope.teamId);
  if (!tenant.active)
    throw new Error('Owned security fixture writer unavailable');
  return { ...tenant, active: tenant.active };
}

/** Explicit second-team fixture metadata. OSS registration stays single-team;
 * the browser must authenticate this password through the real login route. */
export async function createSecurityForeignOwner(input: Scope) {
  await ownedTenant(input);
  const register: unknown = Reflect.get(User, 'register');
  if (typeof register !== 'function')
    throw new Error('Owned security fixture password registration unavailable');
  const team = await Team.create({
    name: 'Owned foreign security fixture',
    collectorAuthenticationEnforced: true,
  });
  const email = `foreign-security-${randomUUID()}@example.test`;
  const password = `Owned-Foreign-v1-${randomBytes(32).toString('base64url')}!`;
  const user = new User({ email, name: email, team: team._id, role: 'owner' });
  await Reflect.apply(register, User, [user, password]);
  await setupTeamDefaults(team.id);
  return { userId: user.id, teamId: team.id, email, password };
}

function logRow(
  scope: Scope,
  at: number,
  body: string,
  actor = 'alice',
  severity = 'WARN',
) {
  return {
    Timestamp: new Date(at).toISOString(),
    Body: body,
    ServiceName: service,
    SeverityText: severity,
    TraceId: hash(`${scope.teamId}:related-trace`).slice(0, 32),
    SpanId: hash(`${scope.teamId}:related-span`).slice(0, 16),
    LogAttributes: {
      'clicksec.team_id': scope.teamId,
      'clicksec.pipeline_id': scope.pipelineId,
      'clicksec.source_name': 'owned-security-fixture',
      'clicksec.event_id': hash(
        `${scope.teamId}:${at}:${body}:${actor}:${severity}`,
      ),
      'clicksec.event_id_version': 'clicksec.event-id.v1',
      'user.id': actor,
    },
  };
}

async function writeLogs(scope: Scope, rows: ReturnType<typeof logRow>[]) {
  await withSpan('clicksec.security_fixture.write', async span => {
    setBusinessContext({ teamId: scope.teamId });
    span.setAttribute('clicksec.fixture.rows', rows.length);
    const tenant = await ownedTenant(scope);
    const writer = createNativeClient({
      url: tenant.host,
      ...tenant.active.writer,
      log: { level: 127 },
    });
    try {
      await writer.insert({
        table: `${tenant.database}.otel_logs`,
        format: 'JSONEachRow',
        values: rows,
      });
    } finally {
      await writer.close();
    }
  });
}

/** Generated hot rows exercise actual read/evaluation, without claiming ingest. */
export async function prepareSecurityInvestigation(input: Scope) {
  const scope = scopeSchema.parse(input);
  return withSpan('clicksec.security_fixture.prepare', async () => {
    setBusinessContext({ teamId: scope.teamId });
    const tenant = await ownedTenant(scope);
    const to = Math.floor(Date.now() / 60000) * 60000 - 180000;
    const from = to - 60000;
    const hot = logRow(scope, from + 5000, hotBody);
    const spanAttributes = (name: string) => ({
      'clicksec.team_id': scope.teamId,
      'clicksec.pipeline_id': scope.pipelineId,
      'clicksec.source_name': 'owned-security-fixture',
      'clicksec.event_id': hash(`${scope.teamId}:${name}:${hot.Timestamp}`),
      'clicksec.event_id_version': 'clicksec.transport-id.v0',
    });
    const rows = [
      hot,
      logRow(scope, from + 6000, filteredBody, 'alice', 'INFO'),
    ];
    // Four genuinely closed windows for notification controls and expiry.
    for (const offset of [60000, 120000, 180000])
      rows.push(logRow(scope, from + offset + 5000, hotBody));
    rows.push(
      logRow(scope, from - 20000, 'first', 'alice'),
      logRow(scope, from + 10000, 'second', 'alice'),
      logRow(scope, from + 30000, 'first', 'bob'),
      logRow(scope, from + 20000, 'second', 'bob'),
      logRow(scope, from + 25000, 'first', 'carol'),
      logRow(scope, from + 25000, 'second', 'carol'),
      logRow(scope, from + 35000, 'second', 'dave'),
      logRow(scope, from - 6 * 60000, 'first', 'erin'),
      logRow(scope, from + 40000, 'second', 'erin'),
      logRow(scope, from + 15000, 'first', 'frank', 'INFO'),
      logRow(scope, from + 45000, 'second', 'frank'),
    );
    await writeLogs(scope, rows);
    const writer = createNativeClient({
      url: tenant.host,
      ...tenant.active.writer,
      log: { level: 127 },
    });
    try {
      await writer.insert({
        table: `${tenant.database}.otel_traces`,
        format: 'JSONEachRow',
        values: [
          {
            Timestamp: hot.Timestamp,
            TraceId: hot.TraceId,
            SpanId: hot.SpanId,
            ParentSpanId: '',
            SpanName: spanName,
            ServiceName: service,
            Duration: 1000000,
            SpanKind: 'Server',
            StatusCode: 'Ok',
            SpanAttributes: spanAttributes(spanName),
          },
          {
            Timestamp: hot.Timestamp,
            TraceId: hash(`${scope.teamId}:unrelated-trace`).slice(0, 32),
            SpanId: hash(`${scope.teamId}:unrelated-span`).slice(0, 16),
            ParentSpanId: '',
            SpanName: unrelatedSpanName,
            ServiceName: service,
            Duration: 1000000,
            SpanKind: 'Server',
            StatusCode: 'Ok',
            SpanAttributes: spanAttributes(unrelatedSpanName),
          },
        ],
      });
    } finally {
      await writer.close();
    }
    return {
      ...scope,
      sourceId: tenant.sourceIds.logs,
      traceSourceId: tenant.sourceIds.traces,
      hotEventId: hot.LogAttributes['clicksec.event_id'],
      hotObservedAt: hot.Timestamp,
      hotBody,
      filteredBody,
      spanName,
      unrelatedSpanName,
      select,
      filters,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      secondTo: new Date(to + 60000).toISOString(),
      thirdTo: new Date(to + 120000).toISOString(),
      fourthTo: new Date(to + 180000).toISOString(),
    };
  });
}

/** New storage writes may carry historical event time, as late-arriving logs do. */
export async function appendSecurityInvestigation(
  scope: Scope,
  eventTime?: string,
) {
  const at =
    eventTime === undefined
      ? Date.now()
      : Date.parse(z.string().datetime().parse(eventTime));
  const body = `Owned evolving security event ${randomUUID()}`;
  const row = logRow(scope, at, body);
  await writeLogs(scope, [row]);
  return {
    body,
    observedAt: row.Timestamp,
    eventId: row.LogAttributes['clicksec.event_id'],
  };
}

export async function overflowSecurityInvestigation(scope: Scope, to: string) {
  const end = Date.parse(z.string().datetime().parse(to));
  await writeLogs(
    scope,
    Array.from({ length: 5001 }, (_, ordinal) =>
      logRow(scope, end - 30000 + ordinal, 'first', 'overflow'),
    ),
  );
  return { inserted: 5001 };
}

export async function evaluateSecurityInvestigation(
  teamId: string,
  to: string,
) {
  const team = objectId.parse(teamId);
  setBusinessContext({ teamId: team });
  const end = new Date(z.string().datetime().parse(to));
  if (end.getTime() > Date.now())
    throw new Error('Owned security fixture window is not closed');
  const provider = new DefaultAlertProvider();
  for (const task of await provider.getAlertTasks()) {
    if (task.conn.team.toString() !== team) continue;
    const webhooks = await provider.getWebhooks(task.conn.team);
    const client = await provider.getClickHouseClient(
      task.conn,
      undefined,
      task.alerts.map(details => details.source?.from.databaseName ?? null),
    );
    for (const details of task.alerts)
      await processAlert(
        end,
        details,
        client,
        task.conn.id,
        provider,
        webhooks,
      );
  }
  await sendQueued();
}
