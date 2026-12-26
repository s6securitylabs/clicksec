import mongoose, { Schema } from 'mongoose';

import { CHANNEL_KINDS, type ChannelKind } from '@/storage/channels/types';

import {
  DELIVERY_STATES,
  type DeliveryState,
  MESSAGE_KINDS,
  type MessageDetails,
  type MessageKind,
  type NoticeDestination,
} from './types';

// One collection for each table in docs/clicksec/notifications-design.sql. A
// field without a value holds null and is never left out, as in a table. The
// indexes for open records depend on that too.

type ObjectId = mongoose.Types.ObjectId;

const id = { type: Schema.Types.ObjectId, required: true } as const;
const text = { type: String, required: true } as const;
const date = { type: Date, required: true } as const;
const dateOrNull = { type: Date, default: null } as const;
const options = {
  strict: 'throw',
  minimize: false,
  versionKey: false,
} as const;

// Refuses any other field, so an address can never be stored here.
const destinationSchema = new Schema<NoticeDestination>(
  {
    channelId: text,
    channelName: text,
    channelKind: { ...text, enum: CHANNEL_KINDS },
    target: { type: String, default: '' },
    reached: { type: Boolean, required: true },
  },
  { ...options, _id: false },
);

/** What the reader sees as one item: one problem, or many together. */
export interface NoticeRecord {
  _id: ObjectId;
  team: ObjectId;
  /** `alert:<id>`, without the group. */
  source: string;
  combined: boolean;
  openedAt: Date;
  lastMessageAt: Date;
  closedAt: Date | null;
  messageCount: number;
  /**
   * Kept here because a problem can stay open longer than its deliveries are
   * kept, and its recovery must still go to everyone who heard of it.
   */
  destinations: NoticeDestination[];
  expiresAt: Date | null;
}
const noticeSchema = new Schema<NoticeRecord>(
  {
    team: id,
    source: text,
    combined: { type: Boolean, required: true },
    openedAt: date,
    lastMessageAt: date,
    closedAt: dateOrNull,
    messageCount: { type: Number, required: true },
    destinations: { type: [destinationSchema], default: [] },
    expiresAt: dateOrNull,
  },
  options,
);
noticeSchema.index(
  { team: 1, source: 1 },
  {
    name: 'one_open_combined_notice',
    unique: true,
    partialFilterExpression: { combined: true, closedAt: null },
  },
);
noticeSchema.index({ team: 1, source: 1, closedAt: 1 });
noticeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** One alert and one group, from the first failing check until it ends. */
export interface ProblemRecord {
  _id: ObjectId;
  team: ObjectId;
  source: string;
  alert: ObjectId;
  /** Empty when the alert has no groups. */
  group: string;
  /** How the alert was grouped. A change ends the problem, not a recovery. */
  grouping: string;
  title: string;
  openedAt: Date;
  lastSeenAt: Date;
  notice: ObjectId | null;
  announcedAt: Date | null;
  closedAt: Date | null;
  closeReason: 'recovered' | 'stopped' | null;
  expiresAt: Date | null;
}
const problemSchema = new Schema<ProblemRecord>(
  {
    team: id,
    source: text,
    alert: id,
    // `required` refuses an empty text, which is a normal value here.
    group: { type: String, default: '' },
    grouping: { type: String, default: '' },
    title: { type: String, default: '' },
    openedAt: date,
    lastSeenAt: date,
    notice: { type: Schema.Types.ObjectId, default: null },
    announcedAt: dateOrNull,
    closedAt: dateOrNull,
    closeReason: {
      type: String,
      enum: ['recovered', 'stopped', null],
      default: null,
    },
    expiresAt: dateOrNull,
  },
  options,
);
problemSchema.index(
  { team: 1, source: 1, group: 1 },
  {
    name: 'one_open_problem',
    unique: true,
    partialFilterExpression: { closedAt: null },
  },
);
problemSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export interface MessageRecord {
  _id: ObjectId;
  team: ObjectId;
  notice: ObjectId;
  /** Counts up in each notice. Messages leave in this order. */
  number: number;
  kind: MessageKind;
  title: string;
  body: string;
  link: string;
  details: MessageDetails;
  createdAt: Date;
  expiresAt: Date | null;
}
const messageSchema = new Schema<MessageRecord>(
  {
    team: id,
    notice: id,
    number: { type: Number, required: true },
    kind: { ...text, enum: MESSAGE_KINDS },
    title: { type: String, default: '' },
    body: { type: String, default: '' },
    link: { type: String, default: '' },
    details: { type: Schema.Types.Mixed, default: {} },
    createdAt: date,
    expiresAt: dateOrNull,
  },
  options,
);
messageSchema.index({ notice: 1, number: 1 }, { unique: true });
messageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** One message to one destination. */
export interface DeliveryRecord {
  _id: ObjectId;
  team: ObjectId;
  message: ObjectId;
  notice: ObjectId;
  messageNumber: number;
  source: string;
  channel: ObjectId;
  /** Kept here because the channel can be renamed or deleted. */
  channelName: string;
  channelKind: ChannelKind;
  /** One recipient of an email channel, and empty for the others. */
  target: string;
  /** Lower goes first. */
  priority: number;
  state: DeliveryState;
  attempts: number;
  nextAttemptAt: Date | null;
  giveUpAt: Date;
  token: string | null;
  leaseUntil: Date | null;
  handedOverAt: Date | null;
  finishedAt: Date | null;
  resultCode: string | null;
  createdAt: Date;
  expiresAt: Date | null;
}
const deliverySchema = new Schema<DeliveryRecord>(
  {
    team: id,
    message: id,
    notice: id,
    messageNumber: { type: Number, required: true },
    source: text,
    channel: id,
    channelName: text,
    channelKind: { ...text, enum: CHANNEL_KINDS },
    target: { type: String, default: '' },
    priority: { type: Number, required: true },
    state: { ...text, enum: DELIVERY_STATES },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: dateOrNull,
    giveUpAt: date,
    token: { type: String, default: null },
    leaseUntil: dateOrNull,
    handedOverAt: dateOrNull,
    finishedAt: dateOrNull,
    resultCode: { type: String, default: null },
    createdAt: date,
    expiresAt: dateOrNull,
  },
  options,
);
deliverySchema.index({ message: 1, channel: 1, target: 1 }, { unique: true });
// A slow channel must never have two sends at once, however many senders run.
deliverySchema.index(
  { channel: 1 },
  {
    name: 'one_send_per_channel',
    unique: true,
    partialFilterExpression: { state: 'sending' },
  },
);
deliverySchema.index(
  { priority: 1, nextAttemptAt: 1, _id: 1 },
  { name: 'due', partialFilterExpression: { state: 'queued' } },
);
deliverySchema.index({ notice: 1, channel: 1, target: 1, messageNumber: 1 });
// The alert's page lists its newest deliveries.
deliverySchema.index({ team: 1, source: 1, createdAt: -1 });
deliverySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** One try. It is written when the try starts. */
export interface AttemptRecord {
  _id: ObjectId;
  team: ObjectId;
  delivery: ObjectId;
  number: number;
  startedAt: Date;
  endedAt: Date | null;
  outcome: 'sent' | 'not_sent' | 'uncertain' | null;
  resultCode: string | null;
  expiresAt: Date | null;
}
const attemptSchema = new Schema<AttemptRecord>(
  {
    team: id,
    delivery: id,
    number: { type: Number, required: true },
    startedAt: date,
    endedAt: dateOrNull,
    outcome: {
      type: String,
      enum: ['sent', 'not_sent', 'uncertain', null],
      default: null,
    },
    resultCode: { type: String, default: null },
    expiresAt: dateOrNull,
  },
  options,
);
attemptSchema.index({ delivery: 1, number: 1 }, { unique: true });
attemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const NoticeModel = mongoose.model<NoticeRecord>(
  'NotificationNotice',
  noticeSchema,
);
export const ProblemModel = mongoose.model<ProblemRecord>(
  'NotificationProblem',
  problemSchema,
);
export const MessageModel = mongoose.model<MessageRecord>(
  'NotificationMessage',
  messageSchema,
);
export const DeliveryModel = mongoose.model<DeliveryRecord>(
  'NotificationDelivery',
  deliverySchema,
);
export const AttemptModel = mongoose.model<AttemptRecord>(
  'NotificationAttempt',
  attemptSchema,
);

const DAY = 24 * 60 * 60 * 1000;
/**
 * Finished records are kept as long as the findings they belong to, and then
 * MongoDB removes them. An open problem or an unfinished delivery has no such
 * date, and neither has the message of an unfinished delivery.
 */
export const keptUntil = (finished: Date) =>
  new Date(finished.getTime() + 31 * DAY);

/**
 * Make sure that the collections and their indexes exist, and fail if they
 * cannot be made. "One open problem" and "one send for each channel" are true
 * only because of the indexes, and Mongoose makes them in the background.
 */
export async function prepareNotificationStorage(): Promise<void> {
  for (const model of [
    NoticeModel,
    ProblemModel,
    MessageModel,
    DeliveryModel,
    AttemptModel,
  ]) {
    await model.createCollection();
    await model.createIndexes();
  }
}
