import { randomUUID } from 'node:crypto';

import type mongoose from 'mongoose';

import { type Db, transaction } from '@/storage/core';
import { isDuplicateKeyError } from '@/utils/errors';

import {
  AttemptModel,
  DeliveryModel,
  type DeliveryRecord,
  keptUntil,
  MessageModel,
  type MessageRecord,
  NoticeModel,
} from './model';
import type { DeliveryClaim, SendOutcome } from './types';

// The sender's side of the queue. It serves every team.

const MINUTE = 60 * 1000;
export const LEASE_MS = 2 * MINUTE;
const RETRY_AFTER = [1, 5, 15, 60].map(minutes => minutes * MINUTE);
const PAGE = 50;

type ObjectId = mongoose.Types.ObjectId;

/**
 * Only our own codes are stored. The text of a library or a receiver can hold
 * an address.
 */
const safeCode = (code: string) =>
  /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN';

const NOT_HELD = {
  leaseUntil: null,
  nextAttemptAt: null,
} as const;

const finished = (
  state: 'sent' | 'failed' | 'uncertain' | 'cancelled',
  resultCode: string | null,
  now: Date,
) => ({
  ...NOT_HELD,
  state,
  resultCode,
  finishedAt: now,
  expiresAt: keptUntil(now),
});

/** Let a message expire once its last delivery has ended. */
async function releaseMessage(message: ObjectId, now: Date, db: Db) {
  // Two deliveries that end at once both change this record, so MongoDB makes
  // one of them wait and look again.
  await MessageModel.updateOne(
    { _id: message },
    { $set: { expiresAt: keptUntil(now) } },
    { session: db },
  );
  const open = await DeliveryModel.exists({
    message,
    state: { $in: ['queued', 'sending'] },
  }).session(db);
  if (open)
    await MessageModel.updateOne(
      { _id: message },
      { $set: { expiresAt: null } },
      { session: db },
    );
}

/**
 * Remember on the notice that this destination heard of it. The deliveries
 * expire, and a problem can stay open longer than they are kept.
 */
const markReached = ({ notice, channel, target }: DeliveryRecord, db: Db) =>
  NoticeModel.updateOne(
    {
      _id: notice,
      destinations: {
        $elemMatch: { channelId: channel.toString(), target, reached: false },
      },
    },
    { $set: { 'destinations.$.reached': true } },
    { session: db },
  );

/** End a queued delivery that nobody holds. */
const endQueued = (
  { _id, message }: DeliveryRecord,
  state: 'failed' | 'cancelled',
  code: string,
  now: Date,
) =>
  transaction(async db => {
    const { modifiedCount } = await DeliveryModel.updateOne(
      { _id, state: 'queued' },
      { $set: finished(state, code, now) },
      { session: db },
    );
    if (modifiedCount === 1) await releaseMessage(message, now, db);
  });

/**
 * Whether earlier messages of the same notice allow this one to leave. Nothing
 * can put an ended delivery back in the queue, so the answer stays true.
 */
async function checkEarlier(
  delivery: DeliveryRecord,
  { kind }: MessageRecord,
): Promise<'go' | 'pointless' | { waitUntil: Date | null }> {
  const { notice, channel, target, messageNumber } = delivery;
  const open = await DeliveryModel.findOne({
    notice,
    channel,
    target,
    messageNumber: { $lt: messageNumber },
    state: { $in: ['queued', 'sending'] },
  })
    .sort({ messageNumber: 1 })
    .select('nextAttemptAt')
    .lean();
  if (open) return { waitUntil: open.nextAttemptAt };
  // A recovery means nothing to someone who never heard of the problem.
  if (kind !== 'recovery' && kind !== 'stopped') return 'go';
  const record = await NoticeModel.findById(notice)
    .select('destinations')
    .lean();
  const known = record?.destinations.find(
    one => one.channelId === channel.toString() && one.target === target,
  );
  return known?.reached === false ? 'pointless' : 'go';
}

/** Take one queued delivery. Null when another sender was quicker. */
async function hold(
  { _id }: DeliveryRecord,
  message: MessageRecord,
  now: Date,
): Promise<DeliveryClaim | null> {
  const token = randomUUID();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  return transaction(async db => {
    const held = await DeliveryModel.findOneAndUpdate(
      { _id, state: 'queued', nextAttemptAt: { $lte: now } },
      {
        $set: {
          state: 'sending',
          token,
          leaseUntil,
          handedOverAt: null,
          nextAttemptAt: null,
        },
        $inc: { attempts: 1 },
      },
      { new: true, session: db },
    ).lean();
    if (held == null) return null;
    await AttemptModel.create(
      [
        {
          team: held.team,
          delivery: _id,
          number: held.attempts,
          startedAt: now,
        },
      ],
      { session: db },
    );
    return {
      id: _id.toString(),
      team: held.team.toString(),
      token,
      channelId: held.channel.toString(),
      channelKind: held.channelKind,
      target: held.target,
      attempt: held.attempts,
      message: {
        id: message._id.toString(),
        kind: message.kind,
        title: message.title,
        body: message.body,
        link: message.link,
        details: message.details,
      },
    };
  });
}

/**
 * Take the next delivery that may leave now, or null if there is none. Each
 * channel has one send at a time, so a channel that is busy is passed over.
 */
export async function claimDelivery(
  now = new Date(),
): Promise<DeliveryClaim | null> {
  const busy: ObjectId[] = await DeliveryModel.distinct('channel', {
    state: 'sending',
  });
  for (;;) {
    const due: DeliveryRecord[] = await DeliveryModel.find({
      state: 'queued',
      nextAttemptAt: { $lte: now },
      channel: { $nin: busy },
    })
      .sort({ priority: 1, nextAttemptAt: 1, _id: 1 })
      .limit(PAGE)
      .lean();
    if (due.length === 0) return null;
    for (const delivery of due) {
      if (busy.some(channel => channel.equals(delivery.channel))) continue;
      if (delivery.giveUpAt <= now) {
        await endQueued(delivery, 'failed', 'GAVE_UP', now);
        continue;
      }
      const message = await MessageModel.findById(delivery.message).lean();
      if (message == null) {
        // A damaged record ends by itself and holds up nobody else.
        await endQueued(delivery, 'failed', 'MESSAGE_MISSING', now);
        continue;
      }
      const answer = await checkEarlier(delivery, message);
      if (answer === 'pointless') {
        await endQueued(delivery, 'cancelled', 'PROBLEM_NOT_DELIVERED', now);
        continue;
      }
      if (answer !== 'go') {
        if (answer.waitUntil == null) {
          // The earlier one is being sent at this moment.
          busy.push(delivery.channel);
          continue;
        }
        // It cannot leave before the earlier one, so do not look at it until
        // then. Otherwise the queue of a dead channel is read every time.
        const next = Math.max(answer.waitUntil.getTime(), now.getTime() + 1);
        await DeliveryModel.updateOne(
          { _id: delivery._id, state: 'queued' },
          { $set: { nextAttemptAt: new Date(next) } },
        );
        continue;
      }
      try {
        const claim = await hold(delivery, message, now);
        if (claim) return claim;
      } catch (error) {
        // The index allows one send for each channel. Another sender has it.
        if (!isDuplicateKeyError(error)) throw error;
      }
      busy.push(delivery.channel);
    }
  }
}

/**
 * Call this just before the message leaves. False means that this sender no
 * longer holds the delivery and must not send it. The claim lasts its full time
 * from here, so a slow start does not cut the send short.
 */
export async function markHandedOver(
  { id, token }: DeliveryClaim,
  now = new Date(),
): Promise<boolean> {
  const { matchedCount } = await DeliveryModel.updateOne(
    { _id: id, token, state: 'sending', leaseUntil: { $gt: now } },
    {
      $set: {
        handedOverAt: now,
        leaseUntil: new Date(now.getTime() + LEASE_MS),
      },
    },
    { writeConcern: { w: 'majority' } },
  );
  return matchedCount === 1;
}

const endAttempt = (
  delivery: DeliveryRecord,
  outcome: 'sent' | 'not_sent' | 'uncertain',
  resultCode: string | null,
  now: Date,
  db: Db,
) =>
  AttemptModel.updateOne(
    { delivery: delivery._id, number: delivery.attempts },
    {
      $set: { outcome, resultCode, endedAt: now, expiresAt: keptUntil(now) },
    },
    { session: db },
  );

const afterTry = (
  delivery: DeliveryRecord,
  outcome: SendOutcome,
  now: Date,
) => {
  if (outcome.result === 'sent') return finished('sent', null, now);
  if (outcome.result === 'uncertain')
    return finished('uncertain', outcome.code, now);
  const wait = RETRY_AFTER[delivery.attempts - 1] ?? 60 * MINUTE;
  const next = new Date(now.getTime() + wait);
  if (!outcome.retry || next >= delivery.giveUpAt)
    return finished('failed', outcome.code, now);
  return {
    ...NOT_HELD,
    state: 'queued' as const,
    nextAttemptAt: next,
    resultCode: outcome.code,
  };
};

/**
 * Save how a send ended. False when this sender had lost the delivery and the
 * result changes nothing.
 */
export async function finishDelivery(
  { id, token }: DeliveryClaim,
  reported: SendOutcome,
  now = new Date(),
): Promise<boolean> {
  const outcome =
    reported.result === 'sent'
      ? reported
      : { ...reported, code: safeCode(reported.code) };
  return transaction(async db => {
    const delivery = await DeliveryModel.findOne({ _id: id, token })
      .session(db)
      .lean();
    if (delivery == null) return false;
    // A slow sender may learn that it did arrive after its claim ran out.
    const late = delivery.state === 'uncertain' && outcome.result === 'sent';
    if (delivery.state !== 'sending' && !late) return false;
    const change = afterTry(delivery, outcome, now);
    await DeliveryModel.updateOne(
      { _id: id, token },
      { $set: change },
      { session: db },
    );
    if (change.state !== 'queued')
      await releaseMessage(delivery.message, now, db);
    if (outcome.result !== 'not_sent') await markReached(delivery, db);
    await endAttempt(
      delivery,
      outcome.result,
      outcome.result === 'sent' ? null : outcome.code,
      now,
      db,
    );
    return true;
  });
}

/** Do not wait for the next try of anything that is in the queue. */
export const retryQueuedNow = (now = new Date()) =>
  DeliveryModel.updateMany(
    { state: 'queued', nextAttemptAt: { $gt: now } },
    { $set: { nextAttemptAt: now } },
  );

/**
 * Settle sends whose sender has gone. If the message had not been handed over,
 * it is sent again. Otherwise nobody can tell whether it arrived.
 */
export async function releaseExpiredClaims(now = new Date()): Promise<number> {
  const expired = await DeliveryModel.find({
    state: 'sending',
    leaseUntil: { $lte: now },
  })
    .select('token')
    .lean();
  let released = 0;
  for (const { _id, token } of expired)
    released += await transaction(async db => {
      const delivery = await DeliveryModel.findOne({
        _id,
        token,
        state: 'sending',
        leaseUntil: { $lte: now },
      })
        .session(db)
        .lean();
      if (delivery == null) return 0;
      const lost = delivery.handedOverAt != null;
      await DeliveryModel.updateOne(
        { _id, token },
        {
          $set: lost
            ? finished('uncertain', 'SENDER_STOPPED', now)
            : {
                ...NOT_HELD,
                state: 'queued',
                token: null,
                nextAttemptAt: now,
              },
        },
        { session: db },
      );
      if (lost) {
        await releaseMessage(delivery.message, now, db);
        await markReached(delivery, db);
      }
      await endAttempt(
        delivery,
        lost ? 'uncertain' : 'not_sent',
        'SENDER_STOPPED',
        now,
        db,
      );
      return 1;
    });
  return released;
}
