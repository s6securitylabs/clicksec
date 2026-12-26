import { SourceKind, SourceSchemaNoId } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { coreProfile } from '@/services/singleNodeHotContract';
import { RevisionConflictError, teamIdOf } from '@/storage/core';
import type { Source, SourceValues } from '@/storage/sources';
import * as storage from '@/storage/sources';
import { dropEmptyObjects } from '@/utils/emptyObjects';
import { BaseError, StatusCode } from '@/utils/errors';

export function refuseCoreSourceWrite() {
  if (coreProfile())
    throw new BaseError(
      'Owned source',
      StatusCode.FORBIDDEN,
      true,
      'Supported storage sources retain their original installation bindings',
    );
}

export const getSources = (team: string) => storage.listSources(teamIdOf(team));

export async function getSource(team: string, sourceId: string) {
  // Pre-check the sourceId shape so a non-ObjectId input returns null
  // (the caller's "not found" branch) instead of an error.
  if (!mongoose.Types.ObjectId.isValid(sourceId)) {
    return null;
  }
  try {
    return await storage.getSource(teamIdOf(team), sourceId);
  } catch {
    // Defense-in-depth: if reading still fails, treat it as "not found" so the
    // caller can surface a clean error.
    return null;
  }
}

/**
 * The source as our lists, the external API and MCP have always sent it: without
 * empty objects, and with an `id` beside the `_id` of the metadata views.
 */
export function toSourceReply(source: Source): Record<string, unknown> {
  const reply: Record<string, unknown> = dropEmptyObjects(source);
  const views = reply.metadataMaterializedViews;
  if (views == null || typeof views !== 'object' || !('_id' in views)) {
    return reply;
  }
  return {
    ...reply,
    metadataMaterializedViews: { ...views, id: String(views._id) },
  };
}

/**
 * Bind exact-read rows and collision checks to server-owned tenant authority. This sits
 * below every HTTP/MCP adapter so no caller can select another tenant's guard
 * scope. Ordinary sources never retain a caller-supplied binding.
 */
export const bindExactReadTenant = <
  T extends { from: Record<string, unknown> },
>(
  source: T,
  team: string,
): T => {
  const { clicksecTeamId: _caller, ...from } = source.from;
  return {
    ...source,
    from:
      from.clicksecExactRead == null ? from : { ...from, clicksecTeamId: team },
  };
};

export function createSource(team: string, source: SourceValues) {
  refuseCoreSourceWrite();
  if ('fieldMappings' in source && source.fieldMappings !== undefined) {
    const message =
      'Create the source first, then use the mapping save endpoint to configure mappings';
    throw new BaseError(message, StatusCode.BAD_REQUEST, true, message);
  }
  const boundSource = bindExactReadTenant(source, team);
  return storage.createSource(teamIdOf(team), boundSource);
}

export async function updateSource(
  team: string,
  sourceId: string,
  source: SourceValues,
) {
  refuseCoreSourceWrite();
  const teamId = teamIdOf(team);
  const existing = await storage.getSource(teamId, sourceId);
  if (!existing) return null;
  const boundSource = bindExactReadTenant(source, team);

  // Generic forms and MCP replace source configuration, but mapping records
  // belong to the revision-aware mapping writer. Ignore echoed snapshots and
  // preserve the stored record even when an adapter omits it. A kind change
  // away from logs intentionally removes log-only configuration.
  if ('fieldMappings' in boundSource) delete boundSource.fieldMappings;
  if (boundSource.kind === SourceKind.Log && existing.kind === SourceKind.Log) {
    boundSource.fieldMappings = existing.fieldMappings;
  }

  // Both generic replacements and mapping saves advance the storage version, so
  // a change made since the source was read above is never overwritten.
  const replace = async (values: SourceValues) => {
    try {
      return await storage.replaceSource(teamId, existing, values);
    } catch (error) {
      if (!(error instanceof RevisionConflictError)) throw error;
      const message = 'Source or mappings changed; reload before saving';
      throw new BaseError(message, StatusCode.CONFLICT, true, message);
    }
  };
  if (existing.kind === boundSource.kind) return replace(boundSource);

  // Kind changed: validate through Zod before writing, since storage does not
  // check the values of another kind. Uses the no-id schema because callers
  // identify the source via sourceId — any id in the body is ignored.
  const parseResult = SourceSchemaNoId.safeParse(boundSource);
  if (!parseResult.success) {
    throw new Error(
      `Invalid source data: ${parseResult.error.errors.map(e => e.message).join(', ')}`,
    );
  }

  if (!mongoose.Types.ObjectId.isValid(parseResult.data.connection)) {
    throw new Error('Invalid source data: connection must be a valid id');
  }

  return replace(parseResult.data);
}

export function deleteSource(team: string, sourceId: string) {
  refuseCoreSourceWrite();
  return storage.deleteSource(teamIdOf(team), sourceId);
}
