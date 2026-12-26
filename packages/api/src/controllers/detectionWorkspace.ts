import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import mongoose from 'mongoose';
import { z } from 'zod';

import { validateAlertInput } from '@/controllers/alerts';
import Alert, { AlertSource } from '@/models/alert';
import { DetectionQuerySchema } from '@/models/detectionQuerySchema';
import {
  applyDetectionVersionedMutation,
  detectionSnapshotFromDocument,
} from '@/models/detectionVersionHistory';
import {
  insertVersionHistoryRecord,
  isDetectionTombstone,
  type VersionHistoryActor,
} from '@/models/versionHistory';
import { teamIdOf } from '@/storage/core';
import { getSavedSearch } from '@/storage/dashboards';
import { executionTransaction } from '@/tasks/checkAlerts/executionOwnership';
import { Api400Error, Api404Error } from '@/utils/errors';
import { detectionDraftSchema } from '@/utils/zod';

export const DetectionDefinitionSchema = detectionDraftSchema.and(
  z.object({
    correlation: DetectionCorrelationSchema.nullish(),
    query: DetectionQuerySchema.nullish(),
  }),
);
export type DetectionDefinition = z.infer<typeof DetectionDefinitionSchema>;
export function detectionWorkspaceDocument(
  alert: mongoose.HydratedDocument<import('@/models/alert').IAlert>,
) {
  return {
    _id: alert.id,
    ...detectionSnapshotFromDocument(alert),
    version: alert.version ?? 1,
    state: alert.state,
    savedSearchId: alert.savedSearch?.toString(),
    dashboardId: alert.dashboard?.toString(),
    silenced: alert.silenced,
    executionErrors: alert.executionErrors ?? [],
  };
}
async function admitDefinition(team: string, definition: DetectionDefinition) {
  if (definition.source === AlertSource.SAVED_SEARCH) {
    const saved = await getSavedSearch(
      teamIdOf(team),
      definition.savedSearchId,
    );
    if (!saved) throw new Api404Error('Detection reference unavailable');
    if (
      definition.query?.sourceId &&
      definition.query.sourceId !== saved.source.toString()
    )
      throw new Api400Error('Detection Source changed; reload before saving');
    definition.query = DetectionQuerySchema.parse({
      ...(definition.query ?? {
        where: saved.where ?? '',
        whereLanguage: saved.whereLanguage === 'lucene' ? 'lucene' : 'sql',
        select: saved.select,
        filters: saved.filters ?? [],
      }),
      sourceId: saved.source.toString(),
    });
  }
  if (definition.correlation && definition.source !== AlertSource.SAVED_SEARCH)
    throw new Api400Error('Correlation requires one saved-search Source');
  await validateAlertInput(new mongoose.Types.ObjectId(team), definition);
}
export async function createWorkspaceDetection(
  team: string,
  input: unknown,
  actor: VersionHistoryActor,
) {
  const definition = DetectionDefinitionSchema.parse(input);
  await admitDefinition(team, definition);
  return executionTransaction(async session => {
    const alert = new Alert({
      ...definition,
      team,
      savedSearch:
        definition.source === AlertSource.SAVED_SEARCH
          ? definition.savedSearchId
          : null,
      dashboard:
        definition.source === AlertSource.TILE ? definition.dashboardId : null,
      createdBy: actor.userId,
      enabled: false,
      version: 1,
      scheduleStartAt: definition.scheduleStartAt
        ? new Date(definition.scheduleStartAt)
        : null,
    });
    await alert.save({ session });
    await insertVersionHistoryRecord(
      {
        team,
        entityKind: 'detection',
        entityId: alert.id,
        version: 1,
        actor,
        at: new Date(),
        before: { tombstone: true },
        after: detectionSnapshotFromDocument(alert),
        reason: 'Detection draft created',
      },
      session,
    );
    return alert;
  });
}
export async function updateWorkspaceDetection(
  team: string,
  id: string,
  expectedVersion: number,
  input: unknown,
  actor: VersionHistoryActor,
) {
  const definition = DetectionDefinitionSchema.parse(input);
  await admitDefinition(team, definition);
  return applyDetectionVersionedMutation({
    team,
    detectionId: id,
    expectedVersion,
    actor,
    reason: 'Detection draft edited',
    mutate: before => {
      if (isDetectionTombstone(before))
        throw new Api404Error('Detection unavailable');
      const updated = new Alert({
        ...definition,
        savedSearch:
          definition.source === AlertSource.SAVED_SEARCH
            ? definition.savedSearchId
            : null,
        dashboard:
          definition.source === AlertSource.TILE
            ? definition.dashboardId
            : null,
        enabled: false,
        scheduleStartAt: definition.scheduleStartAt
          ? new Date(definition.scheduleStartAt)
          : null,
      });
      return detectionSnapshotFromDocument(updated);
    },
  });
}
export async function setWorkspaceDetectionEnabled(
  team: string,
  id: string,
  expectedVersion: number,
  enabled: boolean,
  actor: VersionHistoryActor,
) {
  return applyDetectionVersionedMutation({
    team,
    detectionId: id,
    expectedVersion,
    actor,
    reason: enabled ? 'Detection enabled' : 'Detection disabled',
    mutate: before => {
      if (isDetectionTombstone(before))
        throw new Api404Error('Detection unavailable');
      return { ...before, enabled };
    },
  });
}
