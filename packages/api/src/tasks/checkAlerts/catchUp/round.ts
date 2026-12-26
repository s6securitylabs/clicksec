import type PQueue from '@esm2cjs/p-queue';
import mongoose from 'mongoose';
import { serializeError } from 'serialize-error';

import AlertGap from '@/models/alertGap';
import { type CatchUpRule, workOnGap } from '@/tasks/checkAlerts/catchUp/work';
import { readAlertBudget } from '@/tasks/checkAlerts/searchBudget';
import logger from '@/utils/logger';

/** Work on missed periods stops this long after the start of the minute. */
const LAST_SECOND_MS = 55_000;
/** A piece needs at least this much time to be worth starting. */
const MIN_PIECE_MS = 3_000;
/** After this many rounds without enough time, one piece runs anyway. */
const MAX_ROUNDS_WITHOUT_A_TURN = 5;

/** Late logs are looked for this long after the last of them arrived. */
const LATE_LOGS_WAIT_MS = 5 * 60_000;

/** Kept between the rounds of one process. A restart may begin at 0 again. */
let roundsWithoutATurn = 0;

/**
 * The work on missed periods in one round of the scheduler. It uses the time
 * that the normal checks leave in the minute, so that the next round starts on
 * time. If the normal checks need the whole minute again and again, one piece
 * still runs now and then, so that a missed period is never stuck.
 */
export class CatchUpRound {
  private readonly startedAt = Date.now();
  private readonly rules = new Map<string, CatchUpRule>();
  /** Normal checks of this round that are not done yet. */
  private readonly checking = new Map<string, Promise<unknown>>();
  /** Rules that another worker has now, or that cannot go on in this round. */
  private readonly notNow = new Set<string>();
  private turns = 0;
  private forced = false;

  addRule(rule: CatchUpRule, check: Promise<unknown>) {
    const { id } = rule.details.alert;
    this.rules.set(id, rule);
    const done = check
      .catch(() => undefined)
      .finally(() => this.checking.delete(id));
    this.checking.set(id, done);
  }

  start(queue: PQueue) {
    const { catchUpConcurrency } = readAlertBudget();
    const workers = Math.min(catchUpConcurrency, queue.concurrency);
    const work = Array.from({ length: workers }, () =>
      queue.add(() => this.work()),
    );
    void Promise.all(work);
  }

  private timeLeft() {
    const minute = Math.floor(this.startedAt / 60_000) * 60_000;
    return minute + LAST_SECOND_MS - Date.now();
  }

  /** How long the next piece may take, or nothing if there is no time. */
  private nextPieceMs() {
    const limit = readAlertBudget().seconds * 1000;
    if (
      this.turns === 0 &&
      roundsWithoutATurn >= MAX_ROUNDS_WITHOUT_A_TURN &&
      this.timeLeft() < limit
    ) {
      this.forced = true;
      return limit;
    }
    const left = this.timeLeft();
    if (left >= MIN_PIECE_MS) return Math.min(limit, left);
  }

  /** The oldest gap of each rule; the rule that has waited longest first. */
  private async nextGap() {
    const alerts = [...this.rules.keys()]
      .filter(id => !this.notNow.has(id))
      .map(id => new mongoose.Types.ObjectId(id));
    if (alerts.length === 0) return;
    const gaps = await AlertGap.find({
      alert: { $in: alerts },
      finishedAt: { $exists: false },
      // Late logs wait a while, so that more windows can share the work.
      $or: [
        { late: { $exists: false } },
        { to: { $lte: new Date(Date.now() - LATE_LOGS_WAIT_MS) } },
      ],
    })
      // Periods without any check come before late logs.
      .sort({ alert: 1, 'late.sliceMs': 1, from: 1 })
      .lean();
    const waited = ({ lastTurnAt }: (typeof gaps)[number]) =>
      lastTurnAt?.getTime() ?? 0;
    const next = gaps
      .filter((gap, i) => !gap.alert.equals(gaps[i - 1]?.alert))
      .sort(
        (a, b) =>
          Number(this.checking.has(a.alert.toString())) -
            Number(this.checking.has(b.alert.toString())) ||
          waited(a) - waited(b),
      )
      .at(0);
    // Another worker may have taken the rule while this one was reading.
    return next && this.notNow.has(next.alert.toString()) ? 'again' : next;
  }

  private async work() {
    try {
      for (;;) {
        const gap = await this.nextGap();
        if (gap === 'again') continue;
        if (!gap && this.checking.size > 0) {
          // A check that is still running can find a missed period. No normal
          // check waits for this place any more.
          await Promise.race(this.checking.values());
          continue;
        }
        if (!gap) {
          if (this.turns === 0 && this.notNow.size === 0)
            roundsWithoutATurn = 0;
          return;
        }
        const id = gap.alert.toString();
        const rule = this.rules.get(id);
        if (!rule) return;
        this.notNow.add(id);
        // A rule has one check at a time.
        await this.checking.get(id);
        const pieceMs = this.nextPieceMs();
        if (pieceMs === undefined) {
          if (this.turns === 0) roundsWithoutATurn++;
          return;
        }
        this.turns++;
        const current = await AlertGap.findOneAndUpdate(
          { _id: gap._id, finishedAt: { $exists: false } },
          { $set: { lastTurnAt: new Date() }, $inc: { turns: 1 } },
          { new: true },
        ).lean();
        const result = current
          ? await this.piece(rule, current, pieceMs)
          : 'moved';
        if (result === 'moved') this.notNow.delete(id);
        // A window that needs more time than most rounds have left also gets
        // its full time now and then.
        if (result !== 'cut_short') roundsWithoutATurn = 0;
        else if (this.turns === 1) roundsWithoutATurn++;
        if (this.forced) return;
      }
    } catch (error) {
      logger.error(
        { error: serializeError(error) },
        'The work on missed periods stopped for this round',
      );
    }
  }

  private async piece(
    rule: CatchUpRule,
    gap: Parameters<typeof workOnGap>[1],
    pieceMs: number,
  ) {
    try {
      return await workOnGap(rule, gap, {
        abortSignal: AbortSignal.timeout(pieceMs),
        cutShort: pieceMs < readAlertBudget().seconds * 1000,
      });
    } catch (error) {
      logger.error(
        { alertId: gap.alert, gap: gap._id, error: serializeError(error) },
        'Failed to work on a missed period; it is tried again next round',
      );
      return 'waits' as const;
    }
  }
}
