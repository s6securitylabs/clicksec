import mongoose from 'mongoose';

// What every storage area shares. Areas return plain objects: no Mongoose
// document or query leaves this folder, so that moving an area to PostgreSQL
// changes nothing outside it.

/**
 * A team id. Make one only from a signed-in user, a checked token or a stored
 * record, so that another id cannot be passed in its place by mistake.
 */
export type TeamId = string & { readonly __teamId: unique symbol };

const isObjectIdText = (value: string) => /^[a-f0-9]{24}$/i.test(value);

export function toTeamId(value: string | mongoose.Types.ObjectId): TeamId {
  const id = value.toString().toLowerCase();
  if (!isObjectIdText(id)) throw new Error('Invalid team id');
  return id as TeamId;
}

/** Null for text that cannot be the id of anything we store. */
export const toObjectId = (value: string): mongoose.Types.ObjectId | null =>
  isObjectIdText(value) ? new mongoose.Types.ObjectId(value) : null;

/** For a record whose id must be known before the transaction that stores it. */
export const newId = () => new mongoose.Types.ObjectId().toString();

/** The record was changed after the caller read it. */
export class RevisionConflictError extends Error {
  constructor() {
    super('The record was changed by someone else');
    this.name = 'RevisionConflictError';
  }
}

export class DuplicateNameError extends Error {
  constructor() {
    super('The name is already in use');
    this.name = 'DuplicateNameError';
  }
}

/**
 * An open transaction. A function that takes one works alone without it. Pass
 * the same one to several areas and their changes are saved together.
 */
export type Db = mongoose.ClientSession;

/**
 * Run `work` in a transaction. MongoDB may run it more than once, so it must
 * not send anything or call another service.
 */
export async function transaction<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result: { value: T } | undefined;
    // The driver returns what the database said about the commit, so keep the
    // result of the last run and return it once the commit has succeeded.
    await session.withTransaction(
      async () => {
        result = undefined;
        result = { value: await work(session) };
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    );
    if (result === undefined) throw new Error('The transaction did not run');
    return result.value;
  } finally {
    await session.endSession();
  }
}

/**
 * The team of a signed-in user. Unlike toTeamId this also accepts the short
 * text that local mode uses, which MongoDB stores as the id made of its bytes.
 */
export const teamIdOf = (
  value: string | mongoose.Types.ObjectId | mongoose.Document['_id'],
): TeamId => toTeamId(new mongoose.Types.ObjectId(value));
