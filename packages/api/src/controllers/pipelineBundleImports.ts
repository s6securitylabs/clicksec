import mongoose from 'mongoose';

import { isPipelineNameDuplicate } from '@/controllers/pipelineBundleImportDuplicate';
import type { PipelineBundleImportInput } from '@/controllers/pipelineBundleImportHttp';
import { MAX_PIPELINES_PER_TEAM } from '@/controllers/pipelines';
import { completeVerifiedImportInSession } from '@/lifecycle/pipelineLifecycleImportCommit';
import { authorizeBacklogChange } from '@/lifecycle/pipelineLifecycleMutationService';
import { PipelineModel } from '@/models/pipeline';
import {
  type ImportedSecretBinding,
  type IPipelineBundleImport,
  PipelineBundleImportModel,
} from '@/models/pipelineBundleImport';
import {
  applyVersionedMutationInSession,
  insertVersionHistoryRecord,
  type PipelineHistorySnapshot,
  PipelineHistorySnapshotSchema,
  VersionConflictError,
} from '@/models/versionHistory';
import {
  admitPipelineBundle,
  BundleAdmissionError,
  BundleReplayError,
} from '@/pipelines/bundleImportAdmission';
import { PipelineValidationError } from '@/pipelines/errors';
import { assertNoNewLakeFirehose } from '@/pipelines/lakeFirehoseAvailability';
import {
  assertQueuePreservingPipelineMutation,
  PipelineDrainRequiredError,
} from '@/pipelines/queueLifecycleService';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';
import type { PreparedSecret } from '@/pipelines/secretMemoryProtocol';
import { DuplicateNameError, teamIdOf } from '@/storage/core';
import { createSecret, replaceSecret } from '@/storage/pipelineSecrets';
import { isDuplicateKeyError } from '@/utils/errors';

const writeManagedSecrets = async (
  team: string,
  prior: IPipelineBundleImport | null,
  prepared: PreparedSecret[],
  keyId: string,
  session: mongoose.ClientSession,
): Promise<ImportedSecretBinding[]> => {
  const bindings: ImportedSecretBinding[] = [];
  for (const secret of prepared) {
    const previous = prior?.secretBindings.find(
      binding => binding.referenceName === secret.referenceName,
    );
    const targetSecretId =
      previous?.targetSecretId ?? new mongoose.Types.ObjectId();
    const values = { name: secret.name, ciphertext: secret.ciphertext, keyId };
    if (previous == null) {
      await createSecret(
        teamIdOf(team),
        { ...values, id: targetSecretId },
        session,
      );
    } else if (
      (await replaceSecret(teamIdOf(team), targetSecretId, values, session)) ===
      null
    ) {
      throw new VersionConflictError();
    }
    bindings.push({
      referenceName: secret.referenceName,
      sourceSecretVersion: secret.sourceSecretVersion,
      targetSecretId,
    });
  }
  return bindings;
};

const historySnapshot = (
  definition: PipelineDefinition,
): PipelineHistorySnapshot => {
  const { version: _version, ...snapshot } = definition;
  return PipelineHistorySnapshotSchema.parse(snapshot);
};

export const importPipelineBundle = async (
  input: PipelineBundleImportInput,
) => {
  const admitted = await admitPipelineBundle(input);
  if (admitted.repeated != null) {
    return { receipt: admitted.repeated, repeated: true } as const;
  }
  const encrypted = {
    keyId: admitted.keyId,
    values: admitted.preparedSecrets,
  };
  const importedAt = new Date();
  const session = await PipelineModel.db.startSession();
  let receipt: IPipelineBundleImport | undefined;
  try {
    await session.withTransaction(
      async () => {
        let backlog: Awaited<ReturnType<typeof authorizeBacklogChange>> = {};
        const { payload } = admitted.transport;
        const prior = await PipelineBundleImportModel.findOne({
          team: input.team,
          sourceDeploymentId: payload.source.deploymentId,
          sourcePipelineId: payload.pipeline.id,
        })
          .sort({ importedAt: -1 })
          .session(session);
        if (
          (input.expectedVersion === 0 && prior != null) ||
          (input.expectedVersion > 0 && prior == null)
        ) {
          throw new VersionConflictError();
        }
        const targetPipelineId =
          prior?.targetPipelineId ?? admitted.targetPipelineId;
        const snapshot = historySnapshot(admitted.pipeline);
        let targetPipelineVersion: number;
        if (input.expectedVersion === 0) {
          assertNoNewLakeFirehose(null, admitted.pipeline);
          const count = await PipelineModel.countDocuments({
            team: input.team,
            tombstonedAt: { $exists: false },
          }).session(session);
          if (count >= MAX_PIPELINES_PER_TEAM) throw new BundleAdmissionError();
          await PipelineModel.create(
            [
              {
                _id: targetPipelineId,
                team: input.team,
                ...snapshot,
                version: 1,
              },
            ],
            { session },
          );
          await insertVersionHistoryRecord(
            {
              team: input.team,
              entityKind: 'pipeline',
              entityId: targetPipelineId.toString(),
              version: 1,
              actor: input.actor,
              at: importedAt,
              before: { tombstone: true },
              after: snapshot,
              reason: `Imported bundle ${payload.bundleId}`,
            },
            session,
          );
          targetPipelineVersion = 1;
        } else {
          const current = await PipelineModel.findOne({
            _id: targetPipelineId,
            team: input.team,
            version: input.expectedVersion,
            tombstonedAt: { $exists: false },
          }).session(session);
          if (current == null) throw new VersionConflictError();
          const plain = current.toObject();
          const currentDefinition = parsePipelineDefinition(
            {
              schemaVersion: plain.schemaVersion,
              version: plain.version,
              name: plain.name,
              enabled: plain.enabled,
              target: plain.target,
              sources: plain.sources,
              processors: plain.processors,
              routes: plain.routes,
              destinations: plain.destinations,
            },
            current._id.toString(),
          );
          assertNoNewLakeFirehose(currentDefinition, admitted.pipeline);
          try {
            assertQueuePreservingPipelineMutation(
              currentDefinition,
              admitted.pipeline,
            );
          } catch (error) {
            if (!(error instanceof PipelineDrainRequiredError)) throw error;
            backlog = await authorizeBacklogChange(
              {
                teamId: input.team,
                pipelineId: targetPipelineId.toString(),
                kind: 'import',
                before: currentDefinition,
                after: admitted.pipeline,
                actor: input.actor,
                reason: `Safely import bundle ${payload.bundleId}`,
                intentScope: admitted.bundleDigest,
                now: importedAt,
              },
              session,
            );
          }
          const updated = await applyVersionedMutationInSession(
            {
              model: PipelineModel,
              filter: { _id: targetPipelineId, team: input.team },
              expectedVersion: input.expectedVersion,
              actor: input.actor,
              at: importedAt,
              mutate: () => snapshot,
              precondition: backlog.precondition,
              reason: `Imported bundle ${payload.bundleId}`,
            },
            session,
          );
          targetPipelineVersion = updated.version;
        }
        const secretBindings = await writeManagedSecrets(
          input.team,
          prior,
          encrypted.values,
          encrypted.keyId,
          session,
        );
        [receipt] = await PipelineBundleImportModel.create(
          [
            {
              team: input.team,
              actorUserId: input.actor.userId,
              actorEmail: input.actor.email,
              bundleId: payload.bundleId,
              bundleDigest: admitted.bundleDigest,
              sequence: payload.sequence,
              sourceDeploymentId: payload.source.deploymentId,
              sourceTeamProvenance: payload.source.teamProvenance,
              signerKeyId: payload.source.signer.keyId,
              signerFingerprint: payload.source.signer.fingerprint,
              targetDeploymentId: payload.target.deploymentId,
              targetRecipientFingerprint: payload.target.recipientFingerprint,
              sourcePipelineId: payload.pipeline.id,
              sourcePipelineVersion: payload.pipeline.version,
              sourcePipelineHash: payload.pipeline.hash,
              targetPipelineId,
              targetPipelineVersion,
              secretBindings,
              importedAt,
            },
          ],
          { session },
        );
        if (backlog.operationId != null) {
          await completeVerifiedImportInSession(
            {
              operationId: backlog.operationId,
              teamId: input.team,
              pipelineId: targetPipelineId.toString(),
            },
            session,
          );
        }
      },
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      },
    );
  } catch (error) {
    // A secret's name is refused in the same way as the pipeline's.
    if (error instanceof DuplicateNameError) {
      throw new PipelineValidationError(['name']);
    }
    if (isDuplicateKeyError(error)) {
      if (isPipelineNameDuplicate(error)) {
        throw new PipelineValidationError(['name']);
      }
      const existing = await PipelineBundleImportModel.findOne({
        team: input.team,
        bundleId: admitted.transport.payload.bundleId,
      });
      if (existing?.bundleDigest === admitted.bundleDigest) {
        return { receipt: existing, repeated: true } as const;
      }
      throw new BundleReplayError();
    }
    throw error;
  } finally {
    encrypted.values.forEach(value => value.ciphertext.fill(0));
    await session.endSession();
  }
  if (receipt == null) throw new Error('PipelineBundleImportFailed');
  return { receipt, repeated: false } as const;
};
