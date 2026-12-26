import mongoose from 'mongoose';

import {
  caseReferenceLimit,
  sameEvidencePin,
} from '@/controllers/caseEvidencePins';
import Case, {
  type CaseStatus,
  type ICase,
  type ICaseEvidence,
} from '@/models/case';
import { teamIdOf } from '@/storage/core';
import { getSource } from '@/storage/sources';
import { releaseExecutionsFromCase } from '@/tasks/checkAlerts/executionRetention';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';
import { BaseError, StatusCode } from '@/utils/errors';

const validObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

export type CaseInput = Readonly<{
  name: string;
  summary?: string | null;
  status?: CaseStatus;
}>;

export type EvidenceInput = Readonly<{
  sourceId: string;
  eventId: string;
  observedAt?: string | null;
  /** Internal checked-row authority; the strict HTTP body cannot supply it. */
  observedAtAuthority?: ICaseEvidence['observedAtAuthority'];
  note?: string | null;
  searchContext?: ICaseEvidence['searchContext'];
  archive?: ICaseEvidence['archive'];
  sourceSnapshot?: ICaseEvidence['sourceSnapshot'];
}>;

export const listCases = async (team: string) =>
  Case.find({ team }).sort({ updatedAt: -1 }).lean();

/** Capture server-owned source metadata once, before resolving an attachment. */
export const prepareEvidenceReference = async (
  team: string,
  input: EvidenceInput,
) => {
  if (!validObjectId(input.sourceId)) return null;
  const source = await getSource(teamIdOf(team), input.sourceId);
  if (!source) return null;
  return {
    ...input,
    sourceSnapshot: {
      connectionId: source.connection.toString(),
      ...source.from,
      kind: source.kind,
      timestampValueExpression: source.timestampValueExpression,
    },
  };
};

/** Null for a case that does not exist *for this team*, so a cross-team read is
 * indistinguishable from a missing one. */
export const getCase = async (team: string, id: string) => {
  if (!validObjectId(id)) return null;
  return Case.findOne({ _id: id, team });
};

export const createCase = async (
  team: string,
  input: CaseInput,
  createdBy?: mongoose.Types.ObjectId | string,
) =>
  new Case({
    team,
    name: input.name,
    ...(input.summary != null && { summary: input.summary }),
    ...(input.status != null && { status: input.status }),
    ...(createdBy != null && { createdBy }),
    evidence: [],
  }).save();

export const updateCase = async (
  team: string,
  id: string,
  input: Partial<Pick<ICase, 'name' | 'summary' | 'status'>>,
) => {
  if (!validObjectId(id)) return null;
  return Case.findOneAndUpdate({ _id: id, team }, input, {
    new: true,
    runValidators: true,
  });
};

export const deleteCase = async (team: string, id: string) => {
  if (!validObjectId(id)) return null;
  return executionTransaction(async session => {
    const deleted = await Case.findOneAndDelete({ _id: id, team }, { session });
    const executionIds = (deleted?.findings ?? []).flatMap(
      finding => finding.executionId ?? [],
    );
    if (deleted && executionIds.length)
      await releaseExecutionsFromCase(team, deleted._id, executionIds, session);
    return deleted;
  });
};

/**
 * Add evidence. Idempotent on (sourceId, eventId): adding the same evidence
 * twice leaves one entry, so a double-click or a retried request cannot inflate
 * a case's evidence count.
 */
export const addEvidence = async (
  team: string,
  id: string,
  input: EvidenceInput,
  addedBy?: mongoose.Types.ObjectId | string,
  contentHash?: string,
  identityVersion?: string,
): Promise<mongoose.HydratedDocument<ICase> | null> => {
  if (!validObjectId(id) || !validObjectId(input.sourceId)) return null;
  // The source must belong to this team. Without this a case could store a
  // reference to another tenant's source id and echo it back (P9-MED-03);
  // resolution would never return its data, but the reference itself should
  // never be accepted.
  const source = await getSource(teamIdOf(team), input.sourceId);
  if (source == null) return null;
  const evidence: ICaseEvidence = {
    sourceId: new mongoose.Types.ObjectId(input.sourceId),
    eventId: input.eventId,
    observedAt: input.observedAt != null ? new Date(input.observedAt) : null,
    observedAtAuthority: input.observedAtAuthority,
    note: input.note ?? null,
    ...(addedBy != null && {
      addedBy: new mongoose.Types.ObjectId(addedBy.toString()),
    }),
    addedAt: new Date(),
    sourceSnapshot: input.sourceSnapshot ?? {
      connectionId: source.connection.toString(),
      ...source.from,
      kind: source.kind,
      timestampValueExpression: source.timestampValueExpression,
    },
    searchContext: input.searchContext,
    archive: input.archive,
    contentHash: contentHash ?? null,
    identityVersion: identityVersion ?? null,
  };
  return Case.findOneAndUpdate(
    {
      _id: id,
      team,
      ...caseReferenceLimit,
      // Only append when this exact (source, event) pair is absent.
      evidence: {
        $not: {
          $elemMatch: {
            sourceId: evidence.sourceId,
            eventId: evidence.eventId,
          },
        },
      },
    },
    { $push: { evidence } },
    { new: true, runValidators: true },
  ).then(async updated => {
    // A null here means either "no such case for this team" or "already
    // present". Distinguish them so idempotency does not look like a 404.
    if (updated != null) return updated;
    const existing = await Case.findOne({ _id: id, team });
    if (!existing) return null;
    const duplicate = existing.evidence.find(
      e =>
        e.sourceId.toString() === input.sourceId && e.eventId === input.eventId,
    );
    if (duplicate && sameEvidencePin(duplicate, evidence)) return existing;
    const message = duplicate
      ? 'This event is already pinned to different evidence provenance'
      : 'A case can contain at most 500 evidence and finding references';
    throw new BaseError(message, StatusCode.CONFLICT, true, message);
  });
};

export const updateEvidenceNote = async (
  team: string,
  id: string,
  input: Pick<EvidenceInput, 'sourceId' | 'eventId' | 'note'>,
) => {
  if (!validObjectId(id) || !validObjectId(input.sourceId)) return null;
  return Case.findOneAndUpdate(
    {
      _id: id,
      team,
      evidence: {
        $elemMatch: {
          sourceId: new mongoose.Types.ObjectId(input.sourceId),
          eventId: input.eventId,
        },
      },
    },
    { $set: { 'evidence.$.note': input.note ?? null } },
    { new: true, runValidators: true },
  );
};

export const removeEvidence = async (
  team: string,
  id: string,
  sourceId: string,
  eventId: string,
) => {
  if (!validObjectId(id) || !validObjectId(sourceId)) return null;
  return Case.findOneAndUpdate(
    { _id: id, team },
    {
      $pull: {
        evidence: { sourceId: new mongoose.Types.ObjectId(sourceId), eventId },
      },
    },
    { new: true },
  );
};
