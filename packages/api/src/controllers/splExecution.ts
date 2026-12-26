import { SourceFieldMappingRecordSchema } from '@hyperdx/common-utils/dist/sourceFieldMappings';
import {
  type SplExecutionRequest,
  type SplProvenance,
  SplProvenanceSchema,
} from '@hyperdx/common-utils/dist/splExecution';
import {
  compileSplPreview,
  splPreviewDataset,
  SplPreviewError,
  type SplPreviewInput,
} from '@hyperdx/common-utils/dist/splPreview';
import { SourceKind } from '@hyperdx/common-utils/dist/types';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

import { EXPRESS_SESSION_SECRET } from '@/config';
import { getConnectionById } from '@/controllers/connection';
import { getSavedSearch } from '@/controllers/savedSearch';
import {
  resolveSourceQueryContext,
  SourceMappingError,
} from '@/controllers/sourceFieldMappings';
import { getSource } from '@/controllers/sources';
import { assertReadOnlySql } from '@/governance/readOnlySql';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';
import { StatusCode } from '@/utils/errors';

export function staleSpl() {
  return new SourceMappingError(
    'Query dependencies changed or inspection expired. Reload and preview the original SPL again before running or saving.',
    StatusCode.CONFLICT,
    'SPL_REINSPECT_REQUIRED',
  );
}
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export async function compileCurrentSpl(
  team: string,
  sourceId: string,
  input: SplPreviewInput,
) {
  const before = await sourceSnapshot(team, sourceId);
  const beforeText = JSON.stringify(before);
  const connectionHash = await currentConnectionHash(
    team,
    before.connection,
    before.from.databaseName,
  );
  const context = await resolveSourceQueryContext(
    team,
    sourceId,
    splPreviewDataset(input.query),
  );
  if (
    beforeText !== JSON.stringify(await sourceSnapshot(team, sourceId)) ||
    connectionHash !==
      (await currentConnectionHash(
        team,
        before.connection,
        before.from.databaseName,
      ))
  )
    throw staleSpl();
  const preview = compileSplPreview(input, context);
  assertReadOnlySql(preview.sql);
  const provenance = SplProvenanceSchema.parse({
    ...Object.fromEntries(
      Object.keys(SplProvenanceSchema.shape)
        .filter(key => key in preview)
        .map(key => [key, preview[key as keyof typeof preview]]),
    ),
    version: 1,
    connectionHash,
    schemaHash: digest(
      JSON.stringify(
        [...context.columns].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        ),
      ),
    ),
    sqlHash: digest(preview.sql),
  });
  return { ...preview, provenance };
}
function signature(
  req: Request,
  provenance: SplProvenance,
  expiresAt: number,
  savedSearchId?: string,
) {
  const { teamId, userId } = getNonNullUserWithTeam(req);
  if (!req.sessionID) throw staleSpl();
  return createHmac('sha256', EXPRESS_SESSION_SECRET)
    .update(
      JSON.stringify([
        'clicksec-spl-inspection-v1',
        teamId.toString(),
        userId.toString(),
        req.sessionID,
        expiresAt,
        savedSearchId ?? null,
        SplProvenanceSchema.parse(provenance),
      ]),
    )
    .digest('hex');
}
export function inspectSpl(
  req: Request,
  preview: Awaited<ReturnType<typeof compileCurrentSpl>>,
  savedSearchId?: string,
) {
  const expiresAt = Date.now() + 10 * 60 * 1000;
  return {
    ...preview,
    ...(savedSearchId ? { savedSearchId } : {}),
    inspection: {
      expiresAt,
      token: signature(req, preview.provenance, expiresAt, savedSearchId),
    },
  };
}
export async function revalidateSpl(team: string, expected: SplProvenance) {
  const current = await compileCurrentSpl(team, expected.sourceId, {
    query: expected.originalQuery,
    from: expected.time.from,
    to: expected.time.to,
  });
  if (
    JSON.stringify(current.provenance) !==
    JSON.stringify(SplProvenanceSchema.parse(expected))
  )
    throw staleSpl();
  return current;
}
async function checkInspection(req: Request, input: SplExecutionRequest) {
  const { provenance, inspection } = input;
  const now = Date.now();
  if (
    inspection.expiresAt <= now ||
    inspection.expiresAt > now + 10 * 60 * 1000 ||
    !timingSafeEqual(
      Buffer.from(inspection.token, 'hex'),
      Buffer.from(
        signature(req, provenance, inspection.expiresAt, input.savedSearchId),
        'hex',
      ),
    )
  )
    throw staleSpl();
  const team = getNonNullUserWithTeam(req).teamId.toString();
  if (input.savedSearchId) {
    const stored = await loadSavedSpl(team, input.savedSearchId);
    if (JSON.stringify(stored) !== JSON.stringify(provenance)) throw staleSpl();
  }
  return team;
}
export function splErrorResponse(
  error: unknown,
  res: import('express').Response,
  next: import('express').NextFunction,
) {
  if (error instanceof SplPreviewError)
    res.status(400).json({
      code: error.code,
      message: error.message,
      position: error.position,
    });
  else if (error instanceof SourceMappingError)
    res
      .status(error.statusCode)
      .json({ code: error.code, message: error.message });
  else next(error);
}

export async function loadSavedSpl(team: string, id: string) {
  const saved = await getSavedSearch(team, id);
  if (!saved)
    throw new SourceMappingError(
      'Saved search not found',
      StatusCode.NOT_FOUND,
      'SAVED_SEARCH_UNAVAILABLE',
    );
  const parsed = SplProvenanceSchema.safeParse(saved.spl);
  if (!parsed.success || parsed.data.sourceId !== saved.source.toString())
    throw staleSpl();
  return parsed.data;
}

async function sourceSnapshot(team: string, id: string) {
  const source = await getSource(team, id);
  if (!source)
    throw new SourceMappingError(
      'Source not found',
      StatusCode.NOT_FOUND,
      'SOURCE_UNAVAILABLE',
    );
  if (source.kind === SourceKind.Log && source.tableFilterExpression?.trim())
    throw new SourceMappingError(
      'SPL execution cannot preserve this source’s table filter. Use native Search for this source.',
      StatusCode.CONFLICT,
      'SOURCE_FILTER_UNSUPPORTED',
    );
  if (source.querySettings?.length)
    throw new SourceMappingError(
      'SPL execution cannot preserve this source’s query settings. Use native Search for this source.',
      StatusCode.CONFLICT,
      'SOURCE_SETTINGS_UNSUPPORTED',
    );
  return {
    connection: source.connection.toString(),
    from: source.from,
    timestampValueExpression: source.timestampValueExpression,
    disabled: source.disabled,
    fieldMappings:
      source.kind === SourceKind.Log ? source.fieldMappings : undefined,
  };
}
export function splConnectionHash(
  connection: {
    id: string;
    host: string;
    username?: string;
    password?: string;
  },
  database?: string,
) {
  // A keyed digest pins the effective reader without exposing its credentials.
  return createHmac('sha256', EXPRESS_SESSION_SECRET)
    .update(
      JSON.stringify([
        'clicksec-spl-connection-v1',
        connection.id,
        connection.host,
        connection.username ?? '',
        connection.password ?? '',
        database ?? null,
      ]),
    )
    .digest('hex');
}
async function currentConnectionHash(
  team: string,
  id: string,
  database: string,
) {
  const binding = await getClicksecManagedReadBinding(team);
  if (
    binding &&
    (binding.teamId !== team ||
      binding.connectionId !== id ||
      binding.database !== database)
  )
    throw new SourceMappingError(
      'Source is outside the managed ClickSec read',
      StatusCode.FORBIDDEN,
      'CONNECTION_UNAVAILABLE',
    );
  const connection = await getConnectionById(team, id, !binding);
  if (!connection)
    throw new SourceMappingError(
      'Source connection is unavailable',
      StatusCode.FORBIDDEN,
      'CONNECTION_UNAVAILABLE',
    );
  return splConnectionHash(
    {
      id,
      host: binding?.host ?? connection.host,
      username: binding?.username ?? connection.username,
      password: binding?.password ?? connection.password,
    },
    binding?.database,
  );
}

export async function validateSplInspection(
  req: Request,
  input: SplExecutionRequest,
) {
  const team = await checkInspection(req, input);
  return revalidateSpl(team, input.provenance);
}

// A queued native read must recheck mutable control-plane dependencies after
// admission. Database DDL still requires the ClickHouse query's own validation.
export async function checkSplExecutionDependencies(
  req: Request,
  input: SplExecutionRequest,
) {
  const team = await checkInspection(req, input);
  const expected = input.provenance;
  const source = await sourceSnapshot(team, expected.sourceId);
  const record = SourceFieldMappingRecordSchema.safeParse(source.fieldMappings);
  if (
    source.disabled ||
    ('clicksecExactRead' in source.from && source.from.clicksecExactRead) ||
    source.connection !== expected.connectionId ||
    source.from.databaseName !== expected.binding.databaseName ||
    source.from.tableName !== expected.binding.tableName ||
    source.timestampValueExpression !==
      expected.binding.timestampValueExpression ||
    !record.success ||
    JSON.stringify(record.data) !==
      JSON.stringify({
        revision: expected.mappingRevision,
        mappings: expected.mapping,
        boundTo: expected.binding,
      }) ||
    (await currentConnectionHash(
      team,
      source.connection,
      source.from.databaseName,
    )) !== expected.connectionHash
  )
    throw staleSpl();
}
