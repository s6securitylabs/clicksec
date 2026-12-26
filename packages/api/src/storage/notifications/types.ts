import type { ChannelKind } from '@/storage/channels';

export const MESSAGE_KINDS = [
  'problem',
  'reminder',
  'recovery',
  'stopped',
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const DELIVERY_STATES = [
  'queued',
  'sending',
  'sent',
  'failed',
  'uncertain',
  'cancelled',
] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** What a sender needs besides the text. The alert's state, times and so on. */
export type MessageDetails = Record<string, unknown>;

/** Where a message goes. Never an address: a sender looks that up. */
export interface Destination {
  channelId: string;
  channelName: string;
  channelKind: ChannelKind;
  /** One recipient of an email channel. Left out for the others. */
  target?: string;
}

/** A destination as its notice remembers it. */
export interface NoticeDestination extends Destination {
  target: string;
  /** A message of the notice arrived there, or may have. */
  reached: boolean;
}

export interface NewMessage {
  title: string;
  body: string;
  link: string;
  details: MessageDetails;
}

export interface OpenProblem {
  id: string;
  group: string;
  title: string;
  /** How the alert was grouped when the problem began. */
  grouping: string;
  openedAt: Date;
  /** Null while nobody has been told. */
  notice: OpenNotice | null;
}

export interface OpenNotice {
  id: string;
  combined: boolean;
  openedAt: Date;
  /** Counts up with each message, so it is also the number of the last one. */
  messageCount: number;
  /** Where its messages went. The recovery goes to the same places. */
  destinations: Destination[];
}

/** The last message of an open notice, and how it went on each channel. */
export interface LastMessage {
  noticeId: string;
  number: number;
  kind: MessageKind;
  deliveries: {
    channelName: string;
    state: DeliveryState;
    resultCode: string | null;
    finishedAt: Date | null;
  }[];
}

/** One delivery that a sender holds. Its token proves that it still does. */
export interface DeliveryClaim {
  id: string;
  team: string;
  token: string;
  channelId: string;
  channelKind: ChannelKind;
  target: string;
  /** Which try this is, counted from 1. */
  attempt: number;
  message: {
    id: string;
    kind: MessageKind;
    title: string;
    body: string;
    link: string;
    details: MessageDetails;
  };
}

export type SendOutcome =
  | { result: 'sent' }
  /** It certainly did not arrive. */
  | { result: 'not_sent'; code: string; retry: boolean }
  /** It may have arrived, so it is never sent again. */
  | { result: 'uncertain'; code: string };

export interface Delivery {
  id: string;
  messageId: string;
  /** Null if the message is missing, which only damage can cause. */
  kind: MessageKind | null;
  title: string;
  channelId: string;
  channelName: string;
  channelKind: ChannelKind;
  state: DeliveryState;
  attempts: number;
  nextAttemptAt: Date | null;
  createdAt: Date;
  finishedAt: Date | null;
  resultCode: string | null;
  /** Why the last try failed, if the time ran out before the next one. */
  lastTryCode: string | null;
}
