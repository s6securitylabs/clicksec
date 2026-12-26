import mongoose from 'mongoose';

/** Throws for text that cannot be an id. */
export const toId = (value: string) => new mongoose.Types.ObjectId(value);

/**
 * A plain copy of a document, with its id as text too. Routes send some of
 * these as they are, so MongoDB's own `__v` stays in as well. Mongoose leaves out
 * a field that holds an empty object, unless `keepEmpty` is set.
 */
export const toRecord = <T>(
  document: mongoose.Document,
  { keepEmpty = false } = {},
): T & { id: string } => ({
  ...document.toObject<T>({ virtuals: false, minimize: !keepEmpty }),
  id: String(document._id),
});
