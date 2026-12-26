import mongoose, { Schema } from 'mongoose';

// Shows that messages are being sent. A sender that hangs writes no error, so
// others have to notice that it has gone quiet.

const MINUTE = 60 * 1000;
export const SENDER_QUIET_AFTER_MS = 2 * MINUTE;
const ID = 'sender';

const SenderStatusModel = mongoose.model<{ _id: string; lastLookAt: Date }>(
  'NotificationSenderStatus',
  new Schema(
    { _id: String, lastLookAt: { type: Date, required: true } },
    { versionKey: false },
  ),
);

/** A sender has just looked at the queue. Several may run at once. */
export async function recordSenderLook(now = new Date()): Promise<void> {
  await SenderStatusModel.updateOne(
    { _id: ID },
    { $max: { lastLookAt: now } },
    { upsert: true },
  );
}

/**
 * Whether any sender has looked at the queue in the last two minutes. Null if
 * there is no connection to the database, instead of waiting for one.
 */
export async function isSenderRunning(
  now = new Date(),
): Promise<boolean | null> {
  if (mongoose.connection.readyState !== 1) return null;
  const status = await SenderStatusModel.findById(ID).lean();
  return (
    status != null &&
    now.getTime() - status.lastLookAt.getTime() < SENDER_QUIET_AFTER_MS
  );
}
