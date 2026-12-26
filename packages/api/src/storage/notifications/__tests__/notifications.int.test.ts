import { objectHash } from '@hyperdx/common-utils/dist/core/utils';
import { WebhookService } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import { z } from 'zod';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import Alert, { AlertState } from '@/models/alert';
import { newId, toTeamId, transaction } from '@/storage/core';
import {
  announce,
  closeNotice,
  closeProblems,
  type Destination,
  listAlertDeliveries,
  listOpenProblems,
  listUndeliveredAlerts,
  openProblems,
} from '@/storage/notifications';
import {
  claimDelivery,
  finishDelivery,
  LEASE_MS,
  markHandedOver,
  releaseExpiredClaims,
  type SendOutcome,
} from '@/storage/notifications/allTeams';
import {
  AttemptModel,
  DeliveryModel,
  MessageModel,
  NoticeModel,
  ProblemModel,
} from '@/storage/notifications/model';
import { stopAt } from '@/testSupport/stopAtWrite';

const MODELS: mongoose.Model<any>[] = [
  AttemptModel,
  DeliveryModel,
  MessageModel,
  NoticeModel,
  ProblemModel,
];
const team = toTeamId(newId());
const otherTeam = toTeamId(newId());
const alertId = newId();
const start = new Date('2026-01-02T03:04:05.678Z');
const after = (ms: number) => new Date(start.getTime() + ms);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const destination = (channelName = 'Receiver'): Destination => ({
  channelId: newId(),
  channelName,
  channelKind: WebhookService.Generic,
});
const text = (title: string) => ({
  title,
  body: `${title} body`,
  link: 'https://clicksec.example/alerts/1',
  details: { state: 'ALERT' },
});

/** Open one problem and tell the destinations, as a check does. */
async function report(
  destinations: Destination[],
  { group = 'host:a', alert = alertId, now = start } = {},
) {
  const problem = newId();
  const notice = newId();
  await transaction(async db => {
    await openProblems(
      team,
      alert,
      [{ id: problem, group, title: group, openedAt: now }],
      db,
    );
    await announce(
      team,
      alert,
      { id: notice, combined: false },
      [problem],
      text(`Problem ${group}`),
      destinations,
      now,
      db,
    );
  });
  return { problem, notice };
}
const recover = (
  { problem, notice }: { problem: string; notice: string },
  now = start,
) =>
  transaction(async db => {
    await closeProblems(team, [problem], 'recovered', now, db);
    return closeNotice(team, notice, 'recovery', text('Recovery'), now, db);
  });

const send = async (outcome: SendOutcome, now = start) => {
  const claim = await claimDelivery(now);
  if (claim == null) return null;
  expect(await markHandedOver(claim, now)).toBe(true);
  expect(await finishDelivery(claim, outcome, now)).toBe(true);
  return claim;
};
const SENT = { result: 'sent' } as const;
const refused = (retry: boolean) =>
  ({ result: 'not_sent', code: 'ECONNREFUSED', retry }) as const;

const everything = async () =>
  Object.fromEntries(
    await Promise.all(
      MODELS.map(async model => [
        model.modelName,
        await model.find().sort({ _id: 1 }).lean(),
      ]),
    ),
  );

describe('notification records', () => {
  beforeAll(async () => {
    await connectDB();
    for (const model of MODELS) await model.init();
  });
  afterEach(clearDBCollections);
  afterAll(closeDB);

  it('keeps what the sender of dev.19 and dev.20 needs, for a way back', async () => {
    const receiver = destination();
    const about = { alertId, isGrouped: true, groupId: 'host:a' };
    const message = {
      ...text('Problem'),
      details: { state: 'ALERT', startTime: 1, endTime: 2, ...about },
    };
    await transaction(db =>
      announce(
        team,
        alertId,
        { id: newId(), combined: false },
        [],
        message,
        [receiver],
        start,
        db,
      ),
    );
    // Copied from deliver.ts of dev.20. A message that does not fit is given up.
    const olderDetails = z.object({
      state: z.nativeEnum(AlertState),
      startTime: z.number(),
      endTime: z.number(),
      eventId: z.string(),
    });
    const claim = await claimDelivery(start);
    expect(olderDetails.parse(claim!.message.details).eventId).toBe(
      // The id that those releases made for this group and channel.
      objectHash({
        alertId,
        channel: { type: 'webhook', id: receiver.channelId },
        isGrouped: true,
        groupId: 'host:a',
      }),
    );
  });

  it('sends a problem and then its recovery', async () => {
    const receiver = destination();
    const ids = await report([receiver]);
    expect(await recover(ids)).toBe(true);
    const problem = await claimDelivery(start);
    expect(problem).toMatchObject({
      team,
      channelId: receiver.channelId,
      attempt: 1,
      message: { kind: 'problem', ...text('Problem host:a') },
    });
    // The recovery waits while the problem is on its way.
    expect(await claimDelivery(start)).toBeNull();
    await finishDelivery(problem!, SENT, start);
    expect((await send(SENT, after(10)))?.message.kind).toBe('recovery');
    expect(await claimDelivery(after(DAY))).toBeNull();
    expect(await listAlertDeliveries(team, alertId)).toMatchObject([
      { state: 'sent', attempts: 1, channelName: 'Receiver' },
      { state: 'sent', attempts: 1, channelName: 'Receiver' },
    ]);
  });

  it('retries only what did not arrive, and later each time', async () => {
    await report([destination()]);
    let now = start;
    const waits: number[] = [];
    for (;;) {
      const [due] = await DeliveryModel.find({ state: 'queued' }).lean();
      if (due == null) break;
      waits.push((due.nextAttemptAt!.getTime() - now.getTime()) / MINUTE);
      now = due.nextAttemptAt!;
      await send(refused(true), now);
    }
    expect(waits.slice(0, 7)).toEqual([0, 1, 5, 15, 60, 60, 60]);
    expect(now.getTime()).toBeLessThan(after(DAY).getTime());
    expect(await listAlertDeliveries(team, alertId)).toMatchObject([
      { state: 'failed', resultCode: 'ECONNREFUSED' },
    ]);
    expect(await AttemptModel.countDocuments()).toBe(waits.length);
  });

  it('says why the last try failed when the time runs out', async () => {
    await report([destination()]);
    await send(refused(true));
    await report([destination()], { group: 'never tried' });
    // No sender runs for a day.
    expect(await claimDelivery(after(DAY))).toBeNull();
    const ended = await listAlertDeliveries(team, alertId);
    expect(ended.map(one => [one.state, one.resultCode, one.attempts])).toEqual(
      expect.arrayContaining([
        ['failed', 'GAVE_UP', 1],
        ['failed', 'GAVE_UP', 0],
      ]),
    );
    expect(
      ended.map(({ attempts, lastTryCode }) => [attempts, lastTryCode]).sort(),
    ).toEqual([
      [0, null],
      [1, 'ECONNREFUSED'],
    ]);
  });

  it.each([
    [refused(false), 'failed'],
    [{ result: 'uncertain', code: 'TIMEOUT' } as const, 'uncertain'],
  ])('does not repeat a send that ended with %j', async (outcome, state) => {
    await report([destination()]);
    await send(outcome);
    expect(await claimDelivery(after(DAY))).toBeNull();
    expect(await listAlertDeliveries(team, alertId)).toMatchObject([
      { state, attempts: 1, resultCode: outcome.code },
    ]);
  });

  it('cancels a recovery when nobody heard of the problem', async () => {
    const [dead, working] = [destination('Dead'), destination('Working')];
    const ids = await report([dead, working]);
    await recover(ids);
    for (let i = 0; i < 2; i += 1) {
      const claim = await claimDelivery(start);
      await finishDelivery(
        claim!,
        claim!.channelId === dead.channelId ? refused(false) : SENT,
        start,
      );
    }
    expect((await send(SENT, after(10)))?.channelId).toBe(working.channelId);
    expect(await claimDelivery(after(10))).toBeNull();
    const ended = await listAlertDeliveries(team, alertId);
    expect(
      ended
        .filter(({ kind }) => kind === 'recovery')
        .map(({ channelName, state }) => [channelName, state])
        .sort(),
    ).toEqual([
      ['Dead', 'cancelled'],
      ['Working', 'sent'],
    ]);
  });

  it('does not let a dead channel hold up a working one', async () => {
    const dead = destination('Dead');
    const working = destination('Working');
    // More than one page of the queue belongs to the dead channel.
    for (let i = 0; i < 60; i += 1)
      await report([dead], { group: `dead:${i}` });
    await report([working], { group: 'working' });
    const stuck = await claimDelivery(start);
    expect(stuck?.channelId).toBe(dead.channelId);
    expect((await send(SENT, after(10)))?.channelId).toBe(working.channelId);
    expect(await claimDelivery(after(10))).toBeNull();
  });

  it('gives each delivery to one of several senders', async () => {
    const channels = Array.from({ length: 6 }, (_, i) => destination(`${i}`));
    for (let i = 0; i < 10; i += 1) {
      const now = new Date();
      const ids = await report(channels, { group: `host:${i}`, now });
      await recover(ids, now);
    }
    const order = new Map<string, string[]>();
    const active = new Set<string>();
    let sent = 0;
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        for (let idle = 0; idle < 20; ) {
          const claim = await claimDelivery();
          if (claim == null) {
            idle += 1;
            await new Promise(done => setTimeout(done, 20));
            continue;
          }
          idle = 0;
          expect(active.has(claim.channelId)).toBe(false);
          active.add(claim.channelId);
          expect(await markHandedOver(claim)).toBe(true);
          const { notice } = (await MessageModel.findById(claim.message.id))!;
          const key = `${claim.channelId}:${notice}`;
          order.set(key, [...(order.get(key) ?? []), claim.message.kind]);
          sent += 1;
          active.delete(claim.channelId);
          await finishDelivery(claim, SENT);
        }
      }),
    );
    expect(sent).toBe(120);
    expect(order.size).toBe(60);
    for (const kinds of order.values())
      expect(kinds).toEqual(['problem', 'recovery']);
  });

  describe('when a sender stops', () => {
    it('sends again if the message had not left', async () => {
      await report([destination()]);
      const lost = (await claimDelivery(start))!;
      expect(await releaseExpiredClaims(after(LEASE_MS - 1))).toBe(0);
      const later = after(LEASE_MS);
      expect(await releaseExpiredClaims(later)).toBe(1);
      expect(await markHandedOver(lost, later)).toBe(false);
      expect((await send(SENT, later))?.attempt).toBe(2);
      expect(await finishDelivery(lost, SENT, later)).toBe(false);
    });

    it('does not send again if the message may have left', async () => {
      await report([destination()]);
      const lost = (await claimDelivery(start))!;
      await markHandedOver(lost, start);
      await releaseExpiredClaims(after(LEASE_MS));
      expect(await claimDelivery(after(DAY))).toBeNull();
      expect(await listAlertDeliveries(team, alertId)).toMatchObject([
        { state: 'uncertain', resultCode: 'SENDER_STOPPED' },
      ]);
      // It was only slow. A failure would prove nothing now, success does.
      expect(await finishDelivery(lost, refused(true), after(DAY))).toBe(false);
      expect(await finishDelivery(lost, SENT, after(DAY))).toBe(true);
      expect(await listAlertDeliveries(team, alertId)).toMatchObject([
        { state: 'sent', resultCode: null },
      ]);
    });
  });

  it.each(['before', 'after'] as const)(
    'loses and repeats nothing when a sender stops %s any database call',
    async when => {
      let stopped = true;
      let calls = 0;
      for (let call = 1; stopped; call += 1) {
        await clearDBCollections();
        await report([destination()]);
        let left = 0;
        const work = async () => {
          const claim = await claimDelivery(start);
          if (!claim || !(await markHandedOver(claim, start))) return;
          left += 1;
          await finishDelivery(claim, SENT, start);
        };
        ({ stopped } = await stopAt(call, when, MODELS, work));
        await releaseExpiredClaims(after(LEASE_MS));
        const again = await claimDelivery(after(LEASE_MS));
        if (again) await finishDelivery(again, SENT, after(LEASE_MS));
        const [{ state }] = await listAlertDeliveries(team, alertId);
        // Never twice. If it left before the result was saved, or was about
        // to leave, that is shown and not hidden.
        expect(left + (again ? 1 : 0)).toBeLessThanOrEqual(1);
        if (left + (again ? 1 : 0) === 0) expect(state).toBe('uncertain');
        else expect(['sent', 'uncertain']).toContain(state);
        calls = call;
      }
      expect(calls).toBeGreaterThan(8);
    },
  );

  it('keeps one open problem for each group, with two writers', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => report([destination()])),
    );
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await ProblemModel.countDocuments()).toBe(1);
    expect(await MessageModel.countDocuments()).toBe(1);
  });

  it('ends a combined notice once, with its last problem', async () => {
    const receiver = destination();
    const other = destination('Other');
    const [a, b, c, notice] = [newId(), newId(), newId(), newId()];
    const add = (ids: string[], to: Destination[]) =>
      transaction(async db => {
        await openProblems(
          team,
          alertId,
          ids.map(id => ({ id, group: id, title: id, openedAt: start })),
          db,
        );
        await announce(
          team,
          alertId,
          { id: notice, combined: true },
          ids,
          text('Many'),
          to,
          start,
          db,
        );
      });
    await add([a, b], [receiver]);
    await add([c], [receiver, other]);
    expect(await NoticeModel.countDocuments()).toBe(1);
    expect(await listOpenProblems(team, alertId)).toHaveLength(3);
    const end = (ids: string[]) =>
      transaction(async db => {
        await closeProblems(team, ids, 'recovered', start, db);
        return closeNotice(team, notice, 'recovery', text('Over'), start, db);
      });
    expect(await end([a, b])).toBe(false);
    expect(await end([c])).toBe(true);
    expect(await end([])).toBe(false);
    const recoveries = (await listAlertDeliveries(team, alertId)).filter(
      ({ kind }) => kind === 'recovery',
    );
    // Everyone who was told, also about only one of them.
    expect(recoveries.map(r => r.channelName).sort()).toEqual([
      'Other',
      'Receiver',
    ]);
  });

  it('never lets anything unfinished expire', async () => {
    const [slow, quick] = [destination('Slow'), destination('Quick')];
    const ids = await report([slow, quick]);
    const dates = async () => ({
      message: (await MessageModel.findOne({ number: 1 }).lean())!.expiresAt,
      notice: (await NoticeModel.findOne().lean())!.expiresAt,
      problem: (await ProblemModel.findOne().lean())!.expiresAt,
      deliveries: (await DeliveryModel.find({ messageNumber: 1 }).lean())
        .filter(({ expiresAt }) => expiresAt != null)
        .map(({ state }) => state),
    });
    const first = (await claimDelivery(start))!;
    await finishDelivery(first, refused(true), start);
    await send(SENT, start);
    expect(await dates()).toEqual({
      message: null,
      notice: null,
      problem: null,
      deliveries: ['sent'],
    });
    await send(SENT, after(MINUTE));
    const kept = after(MINUTE + 31 * DAY);
    expect(await dates()).toMatchObject({ message: kept, notice: null });
    await recover(ids, after(MINUTE));
    expect(await dates()).toEqual({
      message: kept,
      notice: kept,
      problem: kept,
      deliveries: ['sent', 'sent'],
    });
    // MongoDB removes them itself.
    for (const model of MODELS)
      expect(
        (await model.collection.indexes()).filter(
          index => index.expireAfterSeconds === 0,
        ),
      ).toHaveLength(1);
  });

  it('still reaches everyone after the first deliveries have expired', async () => {
    const ids = await report([destination()]);
    await send(SENT);
    await DeliveryModel.deleteMany({});
    await recover(ids, after(40 * DAY));
    expect((await send(SENT, after(40 * DAY)))?.message.kind).toBe('recovery');
  });

  it('remembers who heard of a problem after those deliveries have expired', async () => {
    const [told, unsure, never] = ['Told', 'Unsure', 'Never'].map(name =>
      destination(name),
    );
    const ids = await report([told, unsure, never]);
    const outcomes = new Map<string, SendOutcome>([
      [told.channelId, SENT],
      [unsure.channelId, { result: 'uncertain', code: 'TIMEOUT' }],
      [never.channelId, refused(false)],
    ]);
    for (let i = 0; i < 3; i += 1) {
      const claim = (await claimDelivery(start))!;
      await finishDelivery(claim, outcomes.get(claim.channelId)!, start);
    }
    // A second problem joins the notice later, and that message fails for all.
    const second = newId();
    await transaction(async db => {
      await openProblems(
        team,
        alertId,
        [{ id: second, group: 'b', title: 'b', openedAt: after(20 * DAY) }],
        db,
      );
      await announce(
        team,
        alertId,
        { id: ids.notice, combined: false },
        [second],
        text('Second'),
        [told, unsure, never],
        after(20 * DAY),
        db,
      );
    });
    for (let i = 0; i < 3; i += 1) await send(refused(false), after(20 * DAY));
    // The first deliveries are gone. Only the failed ones are left.
    await DeliveryModel.deleteMany({ messageNumber: 1 });
    const end = after(40 * DAY);
    await transaction(db =>
      closeProblems(team, [second], 'recovered', end, db),
    );
    await recover(ids, end);
    const reached = [await send(SENT, end), await send(SENT, end)];
    expect(reached.map(claim => claim?.channelId).sort()).toEqual(
      [told.channelId, unsure.channelId].sort(),
    );
    expect(await claimDelivery(end)).toBeNull();
    expect(
      (await listAlertDeliveries(team, alertId))
        .filter(({ kind }) => kind === 'recovery')
        .map(({ channelName, state }) => [channelName, state])
        .sort(),
    ).toEqual([
      ['Never', 'cancelled'],
      ['Told', 'sent'],
      ['Unsure', 'sent'],
    ]);
  });

  it('ends a delivery without its message and goes on with the next', async () => {
    await report([destination('Damaged')]);
    await MessageModel.deleteMany({});
    const working = destination('Working');
    await report([working], { group: 'host:b', now: after(1) });
    expect((await send(SENT, after(1)))?.channelId).toBe(working.channelId);
    expect(await listAlertDeliveries(team, alertId)).toMatchObject([
      { channelName: 'Working', state: 'sent' },
      {
        channelName: 'Damaged',
        kind: null,
        state: 'failed',
        resultCode: 'MESSAGE_MISSING',
      },
    ]);
  });

  it('gives a send its full time after a slow start', async () => {
    await report([destination()]);
    const claim = (await claimDelivery(start))!;
    const handedOver = after(LEASE_MS - 1);
    expect(await markHandedOver(claim, handedOver)).toBe(true);
    const end = handedOver.getTime() - start.getTime() + LEASE_MS;
    expect(await releaseExpiredClaims(after(end - 1))).toBe(0);
    expect(await releaseExpiredClaims(after(end))).toBe(1);
  });

  it('stores nothing but a code when a send fails', async () => {
    const receiver = destination();
    await report([receiver]);
    const claim = (await claimDelivery(start))!;
    const address = 'https://example.com/SYNTHETICSECRET-path';
    await finishDelivery(
      claim,
      { result: 'not_sent', code: `connect to ${address}`, retry: false },
      start,
    );
    expect(await listAlertDeliveries(team, alertId)).toMatchObject([
      { state: 'failed', resultCode: 'UNKNOWN' },
    ]);
    // A caller that hands over more than it should is refused.
    await expect(
      report([{ ...receiver, url: address } as Destination], {
        group: 'host:b',
      }),
    ).rejects.toThrow();
    expect(JSON.stringify(await everything())).not.toContain('SYNTHETICSECRET');
  });

  it('knows the alerts whose newest message did not arrive', async () => {
    const toId = (id: string) => new mongoose.Types.ObjectId(id);
    const other = newId();
    await Alert.collection.insertMany([
      { _id: toId(alertId), team: toId(team) },
      { _id: toId(other), team: toId(team) },
    ]);
    const undelivered = async () => [...(await listUndeliveredAlerts(team))];
    expect(await undelivered()).toEqual([]);

    // Waiting for the first try is normal.
    const ids = await report([destination('Dead')]);
    const [first] = await DeliveryModel.find().lean();
    expect(first.nextAttemptAt).toEqual(first.createdAt);
    expect(await undelivered()).toEqual([]);
    await send(refused(true));
    expect(await undelivered()).toEqual([alertId]);
    // Its recovery has not been tried, but waits behind it.
    await recover(ids, after(1000));
    expect(await claimDelivery(after(1000))).toBeNull();
    expect(await undelivered()).toEqual([alertId]);

    // The first message is given up, so its recovery is no longer needed.
    await send(refused(false), after(2 * MINUTE));
    expect(await claimDelivery(after(3 * MINUTE))).toBeNull();
    expect(
      (await listAlertDeliveries(team, alertId)).map(({ state }) => state),
    ).toEqual(['cancelled', 'failed']);
    expect(await undelivered()).toEqual([alertId]);

    // A later message that arrives ends it, and one bad channel is enough.
    const later = after(DAY);
    await report([destination()], { now: later });
    await send(SENT, later);
    expect(await undelivered()).toEqual([]);
    const last = after(2 * DAY);
    await report([destination(), destination('Second')], {
      group: 'host:b',
      now: last,
    });
    await send(SENT, last);
    await send({ result: 'uncertain', code: 'HTTP_503' }, last);
    expect(await undelivered()).toEqual([alertId]);
    expect(await listUndeliveredAlerts(otherTeam)).toEqual(new Set());
  });

  it('finds them without reading the older messages', async () => {
    const ids = Array.from({ length: 25 }, () => newId());
    const toId = (id: string) => new mongoose.Types.ObjectId(id);
    await Promise.all([DeliveryModel.init(), Alert.init()]);
    await Alert.collection.insertMany(
      ids.map(id => ({ _id: toId(id), team: toId(team) })),
    );
    await DeliveryModel.collection.insertMany(
      ids.flatMap((id, n) =>
        Array.from({ length: 200 }, (_, i) => ({
          team: toId(team),
          source: `alert:${id}`,
          message: toId(newId()),
          channel: toId(newId()),
          target: '',
          state: i === 199 && n < 3 ? 'failed' : 'sent',
          attempts: 1,
          createdAt: after(i * MINUTE),
          nextAttemptAt: null,
        })),
      ),
    );
    const { db } = mongoose.connection;
    await db.command({ profile: 0 });
    await db.dropCollection('system.profile').catch(() => undefined);
    await db.command({ profile: 2 });
    let found: Set<string>;
    try {
      found = await listUndeliveredAlerts(team);
    } finally {
      await db.command({ profile: 0 });
    }
    expect([...found].sort()).toEqual(ids.slice(0, 3).sort());
    const [operation, ...others] = await db
      .collection('system.profile')
      .find({ 'command.aggregate': Alert.collection.name })
      .toArray();
    expect(others).toEqual([]);
    // Ask MongoDB about the same query, because it counts each lookup alone.
    const { aggregate, pipeline } = operation.command;
    const { stages } = await db.command({
      explain: { aggregate, pipeline, cursor: {} },
      verbosity: 'executionStats',
    });
    const lookups = stages.filter((stage: object) => '$lookup' in stage);
    expect(lookups).toHaveLength(2);
    for (const lookup of lookups) {
      expect(lookup.indexesUsed).toEqual(['team_1_source_1_createdAt_-1']);
      expect(Number(lookup.collectionScans)).toBe(0);
      // One message for each alert here, and not its 200.
      expect(Number(lookup.totalDocsExamined)).toBeLessThanOrEqual(ids.length);
      expect(Number(lookup.totalKeysExamined)).toBeLessThanOrEqual(
        2 * ids.length,
      );
    }
  });

  it("does not reach another team's records", async () => {
    const { problem, notice } = await report([destination()]);
    const before = await everything();
    expect(await listOpenProblems(otherTeam, alertId)).toEqual([]);
    expect(await listAlertDeliveries(otherTeam, alertId)).toEqual([]);
    await transaction(async db => {
      await closeProblems(otherTeam, [problem], 'stopped', start, db);
      expect(
        await closeNotice(
          otherTeam,
          notice,
          'recovery',
          text('Other'),
          start,
          db,
        ),
      ).toBe(false);
    });
    expect(await everything()).toEqual(before);
  });
});
