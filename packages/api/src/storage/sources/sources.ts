import { SourceKind } from '@hyperdx/common-utils/dist/types';
import type mongoose from 'mongoose';

import {
  LogSource,
  MetricSource,
  PromqlSource,
  SessionSource,
  Source as SourceModel,
  TraceSource,
} from '@/models/source';
import { RevisionConflictError, type TeamId } from '@/storage/core';
import { toId, toRecord } from '@/storage/records';

import type { FieldMappings, Source, SourceValues } from './types';

// Empty objects are kept, so that `from` is always there.
const toSource = (document: mongoose.Document): Source => {
  const source = toRecord<Source>(document, { keepEmpty: true });
  // The query code expects these two as text.
  return {
    ...source,
    team: String(source.team),
    connection: String(source.connection),
  };
};

// Mongoose knows the fields of one kind of source, such as metricTables, only
// in the model of that kind.
function modelFor(kind: SourceKind): mongoose.Model<any> {
  switch (kind) {
    case SourceKind.Log:
      return LogSource;
    case SourceKind.Trace:
      return TraceSource;
    case SourceKind.Session:
      return SessionSource;
    case SourceKind.Metric:
      return MetricSource;
    case SourceKind.Promql:
      return PromqlSource;
    default:
      kind satisfies never;
      throw new Error(`${kind} is not a valid SourceKind`);
  }
}

export async function listSources(team: TeamId): Promise<Source[]> {
  const found = await SourceModel.find({ team });
  return found.map(toSource);
}

export async function getSource(
  team: TeamId,
  id: string,
): Promise<Source | null> {
  const found = await SourceModel.findOne({ _id: id, team });
  return found && toSource(found);
}

export const createSource = async (
  team: TeamId,
  values: SourceValues,
): Promise<Source> =>
  toSource(await modelFor(values.kind).create({ ...values, team }));

/**
 * Put these values in the place of everything the source holds, and raise its
 * revision. Throws RevisionConflictError if it was changed or deleted since
 * `read` was read.
 *
 * Mongoose does not check the values when the kind changes, so check them first.
 */
export async function replaceSource(
  team: TeamId,
  read: Source,
  values: SourceValues,
): Promise<Source> {
  const filter = {
    _id: read._id,
    team: toId(team),
    kind: read.kind,
    __v: read.__v ?? { $exists: false },
  };
  const kept = {
    team: toId(team),
    // Without this, Mongoose would set it to now.
    ...(read.createdAt && { createdAt: read.createdAt }),
    __v: (read.__v ?? 0) + 1,
  };
  const model = modelFor(values.kind);
  if (values.kind === read.kind) {
    const saved = await model.findOneAndReplace(
      filter,
      { ...values, ...kept },
      { new: true },
    );
    if (!saved) throw new RevisionConflictError();
    return toSource(saved);
  }
  // Mongoose cannot change the kind. This is still one write, so the source is
  // never missing in between.
  const replacement = {
    ...values,
    ...kept,
    _id: read._id,
    connection: toId(values.connection),
    updatedAt: new Date(),
  };
  const { matchedCount } = await SourceModel.collection.replaceOne(
    filter,
    replacement,
  );
  if (matchedCount === 0) throw new RevisionConflictError();
  return toSource(model.hydrate(replacement));
}

/**
 * Store which columns hold the Splunk fields of a log source. Throws
 * RevisionConflictError if the source or its mappings changed since `read` was
 * read, or if the mappings are not at the revision before the new one.
 */
export async function saveFieldMappings(
  team: TeamId,
  read: Source,
  fieldMappings: FieldMappings,
): Promise<FieldMappings | undefined> {
  const previous = fieldMappings.revision - 1;
  const saved = await LogSource.findOneAndUpdate(
    {
      _id: read.id,
      team,
      __v: read.__v ?? { $exists: false },
      connection: toId(read.connection),
      from: read.from,
      timestampValueExpression: read.timestampValueExpression,
      disabled: { $ne: true },
      'fieldMappings.revision': previous === 0 ? { $exists: false } : previous,
    },
    { $set: { fieldMappings }, $inc: { __v: 1 } },
    { new: true, runValidators: true },
  );
  if (!saved) throw new RevisionConflictError();
  return saved.fieldMappings;
}

/**
 * Store the source that belongs to the installation, unless it is there
 * already, and return what is stored. Fails if another team has this id.
 * Mongoose does not check the values, so check them first.
 */
export async function addManagedSource(
  team: TeamId,
  id: string,
  values: SourceValues,
): Promise<Source | null> {
  const key = { _id: toId(id), team: toId(team) };
  const now = new Date();
  await SourceModel.collection.updateOne(
    key,
    {
      $setOnInsert: {
        ...values,
        ...key,
        connection: toId(values.connection),
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
  return getSource(team, id);
}

/** False when the team has no such source. */
export const deleteSource = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await SourceModel.findOneAndDelete({ _id: id, team })) !== null;
