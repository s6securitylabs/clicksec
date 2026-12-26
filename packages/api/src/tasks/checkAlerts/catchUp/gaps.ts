import type mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import AlertGap, {
  GAP_KEEP_MS,
  type GapLeftOutReason,
  type IAlertGap,
} from '@/models/alertGap';
import AlertHistory, {
  type IAlertHistory,
  type IUncheckedLogs,
} from '@/models/alertHistory';
import type { IDetectionExecution } from '@/models/detectionExecution';

/**
 * Record the periods that a check found unchecked, in the transaction that
 * saves the check. A repeat finds the same records and changes nothing.
 */
export async function recordGaps(
  run: IDetectionExecution,
  { firing, byArrival }: { firing: boolean; byArrival: boolean },
  session: mongoose.ClientSession,
) {
  const now = new Date();
  for (const { from, to } of run.missed ?? [])
    await AlertGap.updateOne(
      { _id: `${run.alert}:${from.toISOString()}` },
      {
        $setOnInsert: {
          team: run.team,
          alert: run.alert,
          from,
          to,
          checkedTo: from,
          ...(byArrival && { byArrival }),
          ruleVersion: run.ruleVersion,
          // Whoever is on duty already knows about a rule that is firing.
          announced: firing,
          createdAt: now,
          // An unfinished gap of a rule that is off or gone expires as well.
          expiresAt: new Date(now.getTime() + GAP_KEEP_MS),
        },
      },
      { upsert: true, session, setDefaultsOnInsert: true },
    );
}

/** The first slice. It grows as long as the searches stay small. */
const FIRST_SLICE_MS = 24 * 60 * 60_000;

/**
 * Record the late logs that a check left out, in the transaction that saves
 * the check. Checks that follow each other share a record until the work on it
 * begins, because looking for old logs costs the same for one window and many.
 */
export async function recordLateLogs(
  run: IDetectionExecution,
  { arrivedFrom, arrivedTo, writtenBefore }: IUncheckedLogs,
  session: mongoose.ClientSession,
) {
  const extended = await AlertGap.updateOne(
    { alert: run.alert, to: arrivedFrom, late: { $exists: true }, turns: 0 },
    { $set: { to: arrivedTo, 'late.countedDownTo': writtenBefore } },
  ).session(session);
  if (extended.matchedCount) return;
  const now = new Date();
  await AlertGap.updateOne(
    { _id: `${run.alert}:${arrivedFrom.toISOString()}:late` },
    {
      $setOnInsert: {
        team: run.team,
        alert: run.alert,
        from: arrivedFrom,
        to: arrivedTo,
        checkedTo: arrivedFrom,
        byArrival: true,
        late: {
          countedDownTo: writtenBefore,
          sliceMs: FIRST_SLICE_MS,
          counts: [],
        },
        ruleVersion: run.ruleVersion,
        // Everything is judged at once, so one message is enough.
        announced: true,
        createdAt: now,
        expiresAt: new Date(now.getTime() + GAP_KEEP_MS),
      },
    },
    { upsert: true, session, setDefaultsOnInsert: true },
  );
}

/** With matches, the gap stays open until its summary has been sent. */
const finished = (matches: number) =>
  matches === 0
    ? {
        finishedAt: new Date(),
        expiresAt: new Date(Date.now() + GAP_KEEP_MS),
      }
    : {};

/** Move a gap on, in the transaction that saves the findings of a piece. */
export async function advanceGap(
  run: IDetectionExecution,
  histories: IAlertHistory[],
  notice: string | undefined,
  session: mongoose.ClientSession,
) {
  if (!run.gap) return;
  const gap = await AlertGap.findById(run.gap.id).session(session);
  if (!gap || gap.finishedAt) return;
  if (run.gap.summary) {
    await AlertGap.updateOne({ _id: gap._id }, { $set: finished(0) }).session(
      session,
    );
    return;
  }
  if (gap.checkedTo >= run.gap.to) return;
  if (gap.late)
    await AlertHistory.updateMany(
      {
        alert: gap.alert,
        'uncheckedLogs.arrivedFrom': { $gte: gap.from },
        'uncheckedLogs.arrivedTo': { $lte: gap.to },
      },
      { $set: { 'uncheckedLogs.checkedAt': new Date() } },
    ).session(session);
  const matched = histories.filter(({ state }) => state === AlertState.ALERT);
  const times = [
    gap.firstMatch,
    gap.lastMatch,
    ...matched.flatMap(({ gap }) => [gap?.firstMatch, gap?.lastMatch]),
  ].flatMap(date => (date ? [new Date(date).getTime()] : []));
  const matches =
    gap.matches + matched.reduce((sum, { counts }) => sum + counts, 0);
  await AlertGap.updateOne(
    { _id: gap._id },
    {
      $set: {
        checkedTo: run.gap.to,
        failures: 0,
        matches,
        ...(times.length > 0 && {
          firstMatch: new Date(Math.min(...times)),
          lastMatch: new Date(Math.max(...times)),
        }),
        ...(notice && { announced: true, notice }),
        ...(run.gap.to >= gap.to && finished(matches)),
      },
    },
  ).session(session);
}

/** Leave late logs unchecked. The findings go on saying so. */
export const giveUpLateLogs = ({ _id }: Pick<IAlertGap, '_id'>) =>
  AlertGap.updateOne({ _id }, { $set: finished(0) });

/** Give up on a part of a gap, and keep on record which part and why. */
export async function leaveOut(
  gap: Pick<IAlertGap, '_id' | 'checkedTo' | 'to' | 'leftOut' | 'matches'>,
  until: Date,
  reason: GapLeftOutReason,
) {
  const to = until < gap.to ? until : gap.to;
  const before = gap.leftOut.at(-1);
  const joined =
    before?.reason === reason && before.to.getTime() === gap.checkedTo.getTime()
      ? before
      : undefined;
  await AlertGap.updateOne(
    { _id: gap._id, checkedTo: gap.checkedTo },
    {
      $set: {
        leftOut: [
          ...(joined ? gap.leftOut.slice(0, -1) : gap.leftOut),
          { from: joined?.from ?? gap.checkedTo, to, reason },
        ],
        checkedTo: to,
        failures: 0,
        ...(to >= gap.to && finished(gap.matches)),
      },
    },
  );
}
