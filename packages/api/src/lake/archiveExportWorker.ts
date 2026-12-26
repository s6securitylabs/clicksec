import { randomUUID } from 'node:crypto';

import { v5 as uuid } from 'uuid';

import { assertStorageAction } from '@/governance/storagePolicy';
import { resolveArchiveExecutionStorage } from '@/lake/archiveExecutionStorage';
import { ArchiveExportRequestSchema } from '@/lake/archiveExportContract';
import { runArchiveExport } from '@/lake/archiveExportCoordinator';
import {
  archiveExportOutcome,
  type ArchiveExportStage,
  classifyArchiveExportFailure,
} from '@/lake/archiveExportFailure';
import { emitArchiveTestDiagnostic } from '@/lake/archiveExportTestDiagnostics';
import {
  ArchiveExportProgressSchema,
  ClosedExportCohortSchema,
} from '@/lake/archivePersistedContracts';
import { claimArchiveExport } from '@/lake/archiveWorkerLease';
import { persistClosedExportManifest } from '@/lake/exportManifestStore';
import { ProductionArchiveClient } from '@/lake/productionArchiveClient';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import { buildLifecycleCommandIntent } from '@/lifecycle/pipelineLifecycleCommandOutbox';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

const outcomes = getCounter('hyperdx.lake.exports', {
  description: 'Durable bounded archive export outcomes.',
});
const stageVersions = { cohort: 1, object: 2, publish: 3 } as const;
/** Same durable aggregate and active-operation uniqueness as routing/replay. */
export async function runArchiveExportWorkerOnce(
  workerId: string,
  now = new Date(),
) {
  const candidate = await claimArchiveExport(workerId, now);
  if (candidate == null) return false;
  const owned = { _id: candidate._id, active: true, 'lease.owner': workerId };
  const teamId = candidate.team.toString();
  const pipelineId = candidate.pipeline.toString();
  const owner = { teamId, pipelineId, commandId: candidate._id.toString() };
  let request: ReturnType<typeof ArchiveExportRequestSchema.parse> | undefined;
  let client: ProductionArchiveClient | undefined;
  let effectStage: ArchiveExportStage = 'admission';
  let failure: ReturnType<typeof classifyArchiveExportFailure> | undefined;
  const heartbeat = setInterval(
    () =>
      void PipelineLifecycleOperationModel.updateOne(owned, {
        $set: { 'lease.expiresAt': new Date(Date.now() + 120000) },
      }).catch(() => undefined),
    10000,
  );
  let to:
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'recovering'
    | 'reconciliation_required' = 'recovering';
  let reason = 'Archive result must be reconciled';
  try {
    const maxAttempts = candidate.caps.maxAttempts;
    if (
      typeof maxAttempts !== 'number' ||
      !Number.isInteger(maxAttempts) ||
      maxAttempts < 1
    )
      throw new Error('Archive retry budget is invalid');
    const attempts = candidate.horizon.exportAttempts;
    if (
      typeof attempts !== 'number' ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1
    )
      throw new Error('Archive durable retry counter is invalid');
    if (attempts > maxAttempts)
      throw new Error(
        'Archive retry budget exhausted; reconciliation is required',
      );
    const {
      exportProgress: _progress,
      publicationFence: _fence,
      exportAttempts: _attempts,
      exportFailure: _failure,
      ...rawRequest
    } = candidate.horizon;
    request = ArchiveExportRequestSchema.parse(rawRequest);
    const storage = await resolveArchiveExecutionStorage(
      teamId,
      productionLakeConfigurationFromEnvironment(),
      process.env.CLICKSEC_ARCHIVE_DATABASE ?? 'default',
    );
    const configuredClient = new ProductionArchiveClient(
      storage.configuration,
      owner,
      request,
      storage.database,
    );
    client = configuredClient;
    const admittedRequest = request;
    await withSpan('lake.export', async () => {
      setBusinessContext({ teamId, userId: candidate.actor.userId.toString() });
      const current = async () =>
        PipelineLifecycleOperationModel.findOne(owned);
      const active = async () => {
        const op = await current();
        if (op == null) throw new Error('Archive worker lease was lost');
        return op;
      };
      const cancelled = async () => {
        const op = await active();
        return op.cancel != null || op.originalDeadline.getTime() <= Date.now();
      };
      await runArchiveExport({
        owner,
        request: admittedRequest,
        ports: {
          cancelled,
          policy: () =>
            assertStorageAction({
              teamId,
              pipelineId,
              signal: admittedRequest.signal,
              action: 'archive_publish',
              actorId: candidate.actor.userId.toString(),
            }),
          intent: async stage => {
            // Persisted diagnostic stage tracks the effect, not arbitrary error text.
            effectStage = stage;
            if (await cancelled())
              throw new Error(
                'Archive export was cancelled or its deadline expired',
              );
            const command = buildLifecycleCommandIntent(owner.commandId, {
              kind: 'maintenance',
              stateVersion: Reflect.get(stageVersions, stage),
              adapter: 'archive-export',
              target: stage,
              parameterDigest: candidate.intentDigest,
              expectedRemotePrecondition: `pipeline-version-${candidate.expectedPipelineVersion}`,
            });
            await PipelineLifecycleOperationModel.updateOne(
              { ...owned, 'commands.commandId': { $ne: command.commandId } },
              { $push: { commands: { ...command, status: 'issued' } } },
            );
            const op = await active();
            if (!op.commands.some(item => item.commandId === command.commandId))
              throw new Error('Archive intent did not commit');
          },
          checkpoint: async (stage, receipt) => {
            const id = buildLifecycleCommandIntent(owner.commandId, {
              kind: 'maintenance',
              stateVersion: Reflect.get(stageVersions, stage),
              adapter: 'archive-export',
              target: stage,
              parameterDigest: candidate.intentDigest,
              expectedRemotePrecondition: `pipeline-version-${candidate.expectedPipelineVersion}`,
            }).commandId;
            const result = await PipelineLifecycleOperationModel.updateOne(
              { ...owned, 'commands.commandId': id },
              {
                $set: {
                  [`horizon.exportProgress.${stage}`]: receipt,
                  'commands.$.status': 'receipted',
                  'commands.$.remoteIdentity':
                    stage === 'cohort'
                      ? ClosedExportCohortSchema.parse(receipt.cohort).tableUuid
                      : stage === 'object'
                        ? configuredClient.objectKey
                        : String(receipt.manifestId),
                },
              },
            );
            if (result.matchedCount !== 1)
              throw new Error('Archive checkpoint lease was lost');
          },
          materialize: async () => {
            const op = await active();
            const progress = ArchiveExportProgressSchema.parse(
              op.horizon.exportProgress ?? {},
            );
            return configuredClient.materialize(progress?.cohort?.cohort);
          },
          exportObject: async cohort => {
            const op = await active();
            const progress = ArchiveExportProgressSchema.parse(
              op.horizon.exportProgress ?? {},
            );
            return configuredClient.exportObject(
              cohort,
              progress.object?.object,
            );
          },
          verifyCohort: cohort => configuredClient.verifyCohort(cohort),
          publish: async (manifest, identityHash, nativeSchema) => {
            const session =
              await PipelineLifecycleOperationModel.db.startSession();
            let authority;
            try {
              await session.withTransaction(
                async () => {
                  const admitted =
                    await PipelineLifecycleOperationModel.updateOne(
                      {
                        ...owned,
                        cancel: { $exists: false },
                        originalDeadline: { $gt: new Date() },
                      },
                      { $set: { 'horizon.publicationFence': randomUUID() } },
                      { session },
                    );
                  if (admitted.matchedCount !== 1)
                    throw new Error(
                      'Archive publication was cancelled or lease was lost',
                    );
                  authority = await persistClosedExportManifest(
                    {
                      manifestId: uuid(owner.commandId, uuid.URL),
                      owner,
                      manifest,
                      archive: {
                        request: admittedRequest,
                        identityHash,
                        nativeSchema,
                      },
                    },
                    session,
                  );
                },
                { writeConcern: { w: 'majority' } },
              );
            } finally {
              await session.endSession();
            }
            if (authority == null)
              throw new Error('Archive publication did not commit');
            return {
              manifestId: authority.manifestId,
              manifestHash: authority.manifestHash,
            };
          },
        },
      });
    });
    to = 'completed';
    reason =
      'Closed cohort and encrypted Parquet readback matched; immutable manifest published';
  } catch (error) {
    emitArchiveTestDiagnostic(error, effectStage);
    failure = classifyArchiveExportFailure(error, effectStage);
    const op = await PipelineLifecycleOperationModel.findOne(owned);
    ({ to, reason } = archiveExportOutcome(error, {
      cancelled: op?.cancel != null,
      expired: op != null && op.originalDeadline.getTime() <= Date.now(),
    }));
  } finally {
    clearInterval(heartbeat);
    try {
      await client?.close();
    } catch {
      /* Retained effects still need a durable terminal/recovery state. */
    }
  }
  const stateVersion = candidate.stateVersion + 1;
  await PipelineLifecycleOperationModel.updateOne(
    owned,
    {
      $set: {
        state: to,
        stateVersion,
        active: to === 'recovering' || to === 'reconciliation_required',
        ...(failure == null ? {} : { 'horizon.exportFailure': failure }),
      },
      $unset: {
        lease: 1,
        ...(failure == null ? { 'horizon.exportFailure': 1 } : {}),
      },
      $push: {
        history: {
          from: candidate.state,
          to,
          stateVersion,
          at: new Date(),
          actor: candidate.actor,
          reason,
        },
      },
    },
    { runValidators: true },
  );
  outcomes.add(1, { outcome: to, signal: request?.signal ?? 'unknown' });
  return true;
}
