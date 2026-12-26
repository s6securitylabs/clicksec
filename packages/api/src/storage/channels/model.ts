import mongoose, { Schema } from 'mongoose';

import {
  type Channel,
  CHANNEL_KINDS,
  type ChannelKind,
  type ChannelSettings,
} from './types';

export interface ChannelRecord {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  kind: ChannelKind;
  name: string;
  description?: string;
  enabled: boolean;
  summary: string;
  settings: ChannelSettings;
  /** The `pipelinesecrets` record that holds the encrypted part. */
  secret: mongoose.Types.ObjectId;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

const channelSchema = new Schema<ChannelRecord>(
  {
    team: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
    kind: { type: String, enum: CHANNEL_KINDS, required: true },
    name: { type: String, required: true },
    description: { type: String },
    enabled: { type: Boolean, required: true, default: true },
    // Empty for a webhook that an older release stored without an address.
    summary: { type: String, default: '' },
    settings: { type: Schema.Types.Mixed, required: true, default: {} },
    secret: { type: Schema.Types.ObjectId, required: true },
    revision: { type: Number, required: true, min: 1 },
  },
  // An empty `settings` must be stored as {}, never left out.
  { timestamps: true, strict: 'throw', minimize: false, versionKey: false },
);
channelSchema.index({ team: 1, kind: 1, name: 1 }, { unique: true });
// Lists filter on the team and are sorted by id.
channelSchema.index({ team: 1, _id: 1 });

export const ChannelModel = mongoose.model<ChannelRecord>(
  'NotificationChannel',
  channelSchema,
);

export const toChannel = (record: ChannelRecord): Channel => ({
  id: record._id.toString(),
  team: record.team.toString(),
  kind: record.kind,
  name: record.name,
  ...(record.description != null && { description: record.description }),
  enabled: record.enabled,
  summary: record.summary,
  settings: record.settings,
  revision: record.revision,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
});
