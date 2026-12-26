import mongoose from 'mongoose';

import type { TeamId } from '@/storage/core';

import { AttemptModel, DeliveryModel, MessageModel } from './model';
import { alertSource } from './problems';
import type { Delivery } from './types';

// The functions the rest of the app may call for one team. The sender serves
// every team and uses allTeams.ts.

export {
  announce,
  closeNotice,
  closeProblems,
  listLastMessages,
  listOpenProblems,
  markSeen,
  openProblems,
  remind,
  takeOver,
} from './problems';
export type {
  Delivery,
  Destination,
  LastMessage,
  MessageDetails,
  NewMessage,
  OpenNotice,
  OpenProblem,
} from './types';
export { listUndeliveredAlerts } from './undelivered';

/** The newest deliveries of one alert. */
export async function listAlertDeliveries(
  team: TeamId,
  alertId: string,
  limit = 50,
): Promise<Delivery[]> {
  const teamId = new mongoose.Types.ObjectId(team);
  const records = await DeliveryModel.find({
    team: teamId,
    source: alertSource(alertId),
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();
  const messages = await MessageModel.find({
    team: teamId,
    _id: { $in: records.map(record => record.message) },
  })
    .select('kind title')
    .lean();
  // GAVE_UP says that the time ran out. The last try knows what went wrong.
  const gaveUp = records.filter(
    ({ resultCode, attempts }) => resultCode === 'GAVE_UP' && attempts > 0,
  );
  const tries =
    gaveUp.length === 0
      ? []
      : await AttemptModel.find({
          team: teamId,
          $or: gaveUp.map(({ _id, attempts }) => ({
            delivery: _id,
            number: attempts,
          })),
        })
          .select('delivery resultCode')
          .lean();
  const lastTry = new Map(
    tries.map(one => [one.delivery.toString(), one.resultCode]),
  );
  const byId = new Map(messages.map(one => [one._id.toString(), one]));
  return records.map(record => {
    const message = byId.get(record.message.toString());
    return {
      id: record._id.toString(),
      messageId: record.message.toString(),
      kind: message?.kind ?? null,
      title: message?.title ?? '',
      channelId: record.channel.toString(),
      channelName: record.channelName,
      channelKind: record.channelKind,
      state: record.state,
      attempts: record.attempts,
      nextAttemptAt: record.nextAttemptAt,
      createdAt: record.createdAt,
      finishedAt: record.finishedAt,
      resultCode: record.resultCode,
      lastTryCode: lastTry.get(record._id.toString()) ?? null,
    };
  });
}
