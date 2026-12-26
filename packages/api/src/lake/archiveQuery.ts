import { z } from 'zod';

import { deriveLakeLayout, type LakeOwner } from './layout';

const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
const FilterSchema = z
  .object({
    field: z.enum(['severity_text', 'service_name', 'body']),
    value: z.string().min(1).max(256),
  })
  .strict();

export const ArchiveQueryRequestSchema = z
  .object({
    start: z.string().datetime(),
    end: z.string().datetime(),
    snapshotId: z
      .string()
      .regex(/^[1-9][0-9]{0,19}$/)
      .optional(),
    limit: z.number().int().min(1).max(10_000),
    filters: z.array(FilterSchema).max(8),
  })
  .strict()
  .superRefine((value, context) => {
    const duration = Date.parse(value.end) - Date.parse(value.start);
    if (duration <= 0 || duration > MAX_RANGE_MS) {
      context.addIssue({ code: 'custom', message: 'archive range is invalid' });
    }
  });

export type ArchiveQueryRequest = z.infer<typeof ArchiveQueryRequestSchema>;

export function parseArchiveQueryRequest(value: unknown): ArchiveQueryRequest {
  return ArchiveQueryRequestSchema.parse(value);
}

export function buildArchiveQuery(
  owner: LakeOwner,
  request: ArchiveQueryRequest,
) {
  const layout = deriveLakeLayout(owner);
  const filterSql = request.filters
    .map((filter, index) => `${filter.field}={filter${index}:String}`)
    .join(' AND ');
  const snapshotSql = request.snapshotId
    ? ' SETTINGS iceberg_snapshot_id={snapshotId:UInt64}'
    : '';
  const params: Record<string, string | number> = {
    archiveUrl: `catalog://${layout.namespace}/${layout.table}`,
    teamToken: layout.teamToken,
    pipelineToken: layout.pipelineToken,
    start: request.start,
    end: request.end,
    limit: request.limit,
    ...(request.snapshotId && { snapshotId: request.snapshotId }),
  };
  request.filters.forEach((filter, index) => {
    params[`filter${index}`] = filter.value;
  });
  return Object.freeze({
    readOnly: true,
    sql:
      'SELECT * FROM iceberg({archiveUrl:String}) ' +
      'WHERE team_token={teamToken:String} AND pipeline_token={pipelineToken:String} ' +
      'AND event_time >= {start:DateTime64(3)} AND event_time < {end:DateTime64(3)}' +
      (filterSql.length > 0 ? ` AND ${filterSql}` : '') +
      ' ORDER BY event_time,event_id LIMIT {limit:UInt64}' +
      snapshotSql,
    params: Object.freeze(params),
  });
}
