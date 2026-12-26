import mongoose from 'mongoose';

import type { Db, TeamId } from '@/storage/core';

import { eventIdOf } from './eventId';
import {
  DeliveryModel,
  keptUntil,
  MessageModel,
  NoticeModel,
  type NoticeRecord,
  ProblemModel,
} from './model';
import type {
  Destination,
  LastMessage,
  MessageKind,
  NewMessage,
  OpenNotice,
  OpenProblem,
} from './types';

// What a check writes. Everything here takes the transaction that also saves
// the check's result, so either all of it is stored or none.

const HOUR = 60 * 60 * 1000;
/** A message that cannot be delivered is given up after this time. */
const GIVE_UP_AFTER = 24 * HOUR;
const PRIORITY = 1;

/**
 * Not `insertMany`: when the database refuses the whole command, for example
 * because of a write conflict, Mongoose 6 fails in its own error handling. The
 * transaction then never hears of it, and the process ends.
 */
const inserts = <T>(documents: T[]) =>
  documents.map(document => ({ insertOne: { document } }));

const toId = (id: string) => new mongoose.Types.ObjectId(id);
export const ALERT_SOURCE = 'alert:';
export const alertSource = (alertId: string) => `${ALERT_SOURCE}${alertId}`;

const toOpenNotice = (notice: NoticeRecord): OpenNotice => ({
  id: notice._id.toString(),
  combined: notice.combined,
  openedAt: notice.openedAt,
  messageCount: notice.messageCount,
  destinations: notice.destinations,
});

export async function listOpenProblems(
  team: TeamId,
  alertId: string,
  db: Db | null = null,
): Promise<OpenProblem[]> {
  const scope = { team: toId(team), source: alertSource(alertId) };
  // Notices first. A problem that is announced in between is then shown
  // without its notice, never with one that is missing.
  const notices = await NoticeModel.find({ ...scope, closedAt: null })
    .session(db)
    .lean();
  const problems = await ProblemModel.find({ ...scope, closedAt: null })
    .sort({ openedAt: 1, _id: 1 })
    .session(db)
    .lean();
  const byId = new Map(
    notices.map(notice => [notice._id.toString(), toOpenNotice(notice)]),
  );
  return problems.map(problem => ({
    id: problem._id.toString(),
    group: problem.group,
    title: problem.title,
    grouping: problem.grouping,
    openedAt: problem.openedAt,
    notice: problem.notice
      ? (byId.get(problem.notice.toString()) ?? null)
      : null,
  }));
}

/** Ids come from the caller, because a transaction may run more than once. */
export async function openProblems(
  team: TeamId,
  alertId: string,
  problems: {
    id: string;
    group: string;
    grouping?: string;
    title: string;
    openedAt: Date;
  }[],
  db: Db,
): Promise<void> {
  if (problems.length === 0) return;
  await ProblemModel.bulkWrite(
    inserts(
      problems.map(
        ({ id, group, grouping, title, openedAt }) =>
          new ProblemModel({
            _id: toId(id),
            team: toId(team),
            source: alertSource(alertId),
            alert: toId(alertId),
            group,
            grouping: grouping ?? '',
            title,
            openedAt,
            lastSeenAt: openedAt,
          }),
      ),
    ),
    { session: db },
  );
}

/** The check found these problems again. */
export async function markSeen(
  team: TeamId,
  problemIds: string[],
  at: Date,
  db: Db,
): Promise<void> {
  if (problemIds.length === 0) return;
  await ProblemModel.updateMany(
    { team: toId(team), _id: { $in: problemIds.map(toId) }, closedAt: null },
    { $set: { lastSeenAt: at } },
    { session: db },
  );
}

const sameDestination = (a: Destination, b: Destination) =>
  a.channelId === b.channelId && (a.target ?? '') === (b.target ?? '');

const withoutRepeats = <T extends Destination>(all: T[]) =>
  all.filter(
    (one, index) =>
      all.findIndex(other => sameDestination(one, other)) === index,
  );

/** Put a message in the queue, once for each destination. */
async function queueMessage(
  team: TeamId,
  notice: { _id: mongoose.Types.ObjectId; source: string; number: number },
  kind: MessageKind,
  message: NewMessage,
  destinations: Destination[],
  now: Date,
  db: Db,
) {
  const [{ _id }] = await MessageModel.create(
    [
      {
        team: toId(team),
        notice: notice._id,
        number: notice.number,
        kind,
        ...message,
        details: {
          ...message.details,
          // The sender of dev.19 and dev.20 reads the id from here, and gives
          // up a message without it. It has one id for all channels. An alert
          // has one channel until there are routes.
          ...(destinations.length > 0 && {
            eventId: eventIdOf(message.details, destinations[0].channelId),
          }),
        },
        createdAt: now,
        // With nowhere to go there is no delivery that could end.
        expiresAt: destinations.length === 0 ? keptUntil(now) : null,
      },
    ],
    { session: db },
  );
  if (destinations.length === 0) return;
  await DeliveryModel.bulkWrite(
    inserts(
      destinations.map(
        ({ channelId, channelName, channelKind, target }) =>
          new DeliveryModel({
            team: toId(team),
            message: _id,
            notice: notice._id,
            messageNumber: notice.number,
            source: notice.source,
            channel: toId(channelId),
            channelName,
            channelKind,
            target: target ?? '',
            priority: PRIORITY,
            state: 'queued',
            nextAttemptAt: now,
            giveUpAt: new Date(now.getTime() + GIVE_UP_AFTER),
            createdAt: now,
          }),
      ),
    ),
    { session: db },
  );
}

/** Put problems that belong to no notice yet under this one. */
async function attach(
  team: TeamId,
  notice: mongoose.Types.ObjectId,
  problemIds: string[],
  now: Date,
  db: Db,
) {
  const { modifiedCount } = await ProblemModel.updateMany(
    {
      team: toId(team),
      _id: { $in: problemIds.map(toId) },
      closedAt: null,
      notice: null,
    },
    { $set: { notice, announcedAt: now } },
    { session: db },
  );
  if (modifiedCount !== problemIds.length)
    throw new Error('A problem was announced or closed by someone else');
}

/**
 * Open a notice without a message, for problems that an older release has
 * already told these destinations about. They will hear of the recovery.
 */
export async function takeOver(
  team: TeamId,
  alertId: string,
  notice: { id: string; combined: boolean },
  problemIds: string[],
  destinations: Destination[],
  now: Date,
  db: Db,
): Promise<void> {
  const _id = toId(notice.id);
  await NoticeModel.create(
    [
      {
        _id,
        team: toId(team),
        source: alertSource(alertId),
        combined: notice.combined,
        openedAt: now,
        lastMessageAt: now,
        messageCount: 0,
        destinations: withoutRepeats(destinations).map(one => ({
          ...one,
          target: one.target ?? '',
          reached: true,
        })),
      },
    ],
    { session: db },
  );
  await attach(team, _id, problemIds, now, db);
}

/**
 * Tell people about problems that they have not heard of. Uses the notice with
 * this id, and opens it if there is none yet.
 */
export async function announce(
  team: TeamId,
  alertId: string,
  notice: { id: string; combined: boolean },
  problemIds: string[],
  message: NewMessage,
  destinations: Destination[],
  now: Date,
  db: Db,
): Promise<void> {
  const _id = toId(notice.id);
  const scope = { _id, team: toId(team), source: alertSource(alertId) };
  const known = await NoticeModel.findOne({ ...scope, closedAt: null })
    .session(db)
    .lean();
  const all = withoutRepeats([
    ...(known?.destinations ?? []),
    ...destinations.map(one => ({
      ...one,
      target: one.target ?? '',
      reached: false,
    })),
  ]);
  const number = (known?.messageCount ?? 0) + 1;
  const change = {
    lastMessageAt: now,
    messageCount: number,
    destinations: all,
  };
  if (known)
    await NoticeModel.updateOne(scope, { $set: change }, { session: db });
  else
    await NoticeModel.create(
      [{ ...scope, combined: notice.combined, openedAt: now, ...change }],
      { session: db },
    );
  await attach(team, _id, problemIds, now, db);
  await queueMessage(
    team,
    { _id, source: scope.source, number },
    'problem',
    message,
    withoutRepeats(destinations),
    now,
    db,
  );
}

export async function closeProblems(
  team: TeamId,
  problemIds: string[],
  reason: 'recovered' | 'stopped',
  now: Date,
  db: Db,
): Promise<void> {
  if (problemIds.length === 0) return;
  await ProblemModel.updateMany(
    { team: toId(team), _id: { $in: problemIds.map(toId) }, closedAt: null },
    {
      $set: { closedAt: now, closeReason: reason, expiresAt: keptUntil(now) },
    },
    { session: db },
  );
}

/**
 * End a notice whose problems are all closed, and tell everyone who got it.
 * False when a problem is still open, or the notice has already ended.
 */
export async function closeNotice(
  team: TeamId,
  noticeId: string,
  kind: 'recovery' | 'stopped',
  message: NewMessage,
  now: Date,
  db: Db,
): Promise<boolean> {
  const _id = toId(noticeId);
  const scope = { _id, team: toId(team), closedAt: null };
  if (
    await ProblemModel.exists({
      team: scope.team,
      notice: _id,
      closedAt: null,
    }).session(db)
  )
    return false;
  const notice = await NoticeModel.findOneAndUpdate(
    scope,
    {
      $set: { closedAt: now, lastMessageAt: now, expiresAt: keptUntil(now) },
      $inc: { messageCount: 1 },
    },
    { new: true, session: db },
  ).lean();
  if (notice == null) return false;
  await queueMessage(
    team,
    { _id, source: notice.source, number: notice.messageCount },
    kind,
    message,
    notice.destinations,
    now,
    db,
  );
  return true;
}

/** How the last message of each of these notices went. */
export async function listLastMessages(
  team: TeamId,
  notices: Pick<OpenNotice, 'id' | 'messageCount'>[],
): Promise<LastMessage[]> {
  const sent = notices.filter(({ messageCount }) => messageCount > 0);
  if (sent.length === 0) return [];
  const [messages, deliveries] = await Promise.all([
    MessageModel.find({
      team: toId(team),
      $or: sent.map(one => ({
        notice: toId(one.id),
        number: one.messageCount,
      })),
    })
      .select('notice number kind')
      .lean(),
    DeliveryModel.find({
      team: toId(team),
      $or: sent.map(one => ({
        notice: toId(one.id),
        messageNumber: one.messageCount,
      })),
    })
      .select('message channelName state resultCode finishedAt')
      .lean(),
  ]);
  return messages.map(message => ({
    noticeId: message.notice.toString(),
    number: message.number,
    kind: message.kind,
    deliveries: deliveries
      .filter(one => one.message.equals(message._id))
      .map(({ channelName, state, resultCode, finishedAt }) => ({
        channelName,
        state,
        resultCode,
        finishedAt,
      })),
  }));
}

/**
 * Send one more message about a notice that is still open. False if someone
 * else has sent one, or the notice has ended, since `lastNumber` was read. So
 * two checks at the same time send one reminder.
 */
export async function remind(
  team: TeamId,
  noticeId: string,
  lastNumber: number,
  message: NewMessage,
  destinations: Destination[],
  now: Date,
  db: Db,
): Promise<boolean> {
  const scope = {
    _id: toId(noticeId),
    team: toId(team),
    closedAt: null,
    messageCount: lastNumber,
  };
  const known = await NoticeModel.findOne(scope).session(db).lean();
  if (known == null) return false;
  const number = lastNumber + 1;
  const { modifiedCount } = await NoticeModel.updateOne(
    scope,
    {
      $set: {
        lastMessageAt: now,
        messageCount: number,
        destinations: withoutRepeats([
          ...known.destinations,
          ...destinations.map(one => ({
            ...one,
            target: one.target ?? '',
            reached: false,
          })),
        ]),
      },
    },
    { session: db },
  );
  if (modifiedCount !== 1) return false;
  await queueMessage(
    team,
    { _id: known._id, source: known.source, number },
    'reminder',
    message,
    withoutRepeats(destinations),
    now,
    db,
  );
  return true;
}

/**
 * Every alert with an open problem, of all teams, for the task that ends the
 * problems of alerts that are gone. Reads only open problems.
 */
export async function listAlertsWithProblems(): Promise<
  { team: string; alertId: string }[]
> {
  const found = await ProblemModel.aggregate<{
    _id: { team: mongoose.Types.ObjectId; alert: mongoose.Types.ObjectId };
  }>([
    { $match: { closedAt: null } },
    { $group: { _id: { team: '$team', alert: '$alert' } } },
  ]).option({ hint: 'one_open_problem' });
  return found.map(({ _id }) => ({
    team: _id.team.toString(),
    alertId: _id.alert.toString(),
  }));
}
