import { SavedSearchSchema } from '@hyperdx/common-utils/dist/types';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';

type ObjectId = mongoose.Types.ObjectId;

export interface ISavedSearch
  extends Omit<z.infer<typeof SavedSearchSchema>, 'source'> {
  _id: ObjectId;
  team: ObjectId;
  source: ObjectId;
  createdBy?: ObjectId;
  updatedBy?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const savedSearchSchema = new Schema<ISavedSearch>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'Team',
    },

    spl: { type: mongoose.Schema.Types.Mixed, required: false },
    name: String,
    select: String,
    where: String,
    whereLanguage: String,
    orderBy: String,
    source: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'Source',
    },
    tags: [String],
    filters: [{ type: mongoose.Schema.Types.Mixed }],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
  },
  {
    toJSON: { virtuals: true },
    timestamps: true,
  },
);

// Team-scoped list/count queries (e.g. external API pagination) filter on team
// and sort by _id. Compound so the sort is index-covered (no in-memory sort).
savedSearchSchema.index({ team: 1, _id: 1 });

export const SavedSearch = mongoose.model<ISavedSearch>(
  'SavedSearch',
  savedSearchSchema,
);
