import {
  AlertErrorType,
  WebhookService,
} from '@hyperdx/common-utils/dist/types';

import { clearDBCollections } from '@/fixtures';
import Alert, { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import SuppressionRule from '@/models/suppressionRule';
import {
  AttemptModel,
  DeliveryModel,
  MessageModel,
  NoticeModel,
  ProblemModel,
} from '@/storage/notifications/model';
import { MESSAGE_SEARCHES_MS } from '@/tasks/checkAlerts/evaluation/messageSearches';
import * as lifecycle from '@/tasks/checkAlerts/executionLifecycle';
import { endUncheckedProblems } from '@/tasks/checkAlerts/uncheckedProblems';
import { checkedAlerts } from '@/testSupport/checkedAlerts';
import { sendQueued } from '@/testSupport/sendQueued';
import { stopAt } from '@/testSupport/stopAtWrite';
import {
  changeTestWebhook,
  createTestWebhook,
  deleteTestWebhook,
} from '@/testSupport/webhooks';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  // Webhooks may not point at this machine otherwise.
  WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('the messages of a check', () => {
  const {
    deadUrl,
    lastRun,
    moveBack,
    provider,
    receiver,
    setup,
    states,
    titles,
  } = checkedAlerts();

  it('announces a continuing problem once, and then its recovery', async () => {
    const { check, main } = await setup();
    await check(0, { a: 0 });
    expect(await MessageModel.countDocuments()).toBe(0);
    for (const minute of [1, 2, 3]) {
      await check(minute, { a: 5 });
      await sendQueued();
    }
    expect(titles(main)).toEqual(['🚨 Denied logins']);
    expect(main.got[0].body).toContain('host:a');
    await check(4, { a: 0 });
    await sendQueued();
    await check(5, { a: 0 });
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
    // A receiver such as incident.io joins them by this id.
    expect(main.got[1].id).toBe(main.got[0].id);
    expect((await lastRun())?.status).toBe('completed');
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);

    // `fired` is for the check that sent the message. A continuing problem
    // leaves it out, which an older release reads as announced.
    const findings = await AlertHistory.find().sort({ createdAt: 1 }).lean();
    expect(findings.map(({ fired, state }) => [state, fired])).toEqual([
      ['OK', false],
      ['ALERT', true],
      ['ALERT', undefined],
      ['ALERT', undefined],
      ['OK', false],
      ['OK', false],
    ]);
  });

  it('works for an alert without groups', async () => {
    const { check, main } = await setup({ groupBy: undefined });
    await check(1, { all: 3 });
    await check(2, { all: 3 });
    await check(3);
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
    expect(main.got[1].id).toBe(main.got[0].id);
  });

  it('sends both messages, in order, when a late check finds a problem that is over', async () => {
    const { check, main } = await setup();
    await check(0, { b: 0 });
    await check(4, { b: 0 }, { a: 7, b: 0 }, { b: 0 }, { b: 0 });
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
    expect(main.got[0].body).toContain('host:a');
    const finding = await AlertHistory.findOne({ group: 'host:a' }).lean();
    expect(finding).toMatchObject({ state: AlertState.OK, fired: true });
  });

  it('keeps the order when the problem has not been sent before it ends', async () => {
    const { check, main } = await setup();
    await check(1, { a: 5 });
    await check(2, { a: 0 });
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
  });

  it('goes on checking after a send that may have arrived (T11)', async () => {
    const { check, main, current } = await setup();
    main.answer.status = 500;
    await check(1, { a: 5 });
    await sendQueued();
    expect(await states()).toEqual(['Main uncertain HTTP_500']);
    await check(2, { a: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(1);
    expect((await lastRun())?.status).toBe('completed');
    expect((await current()).executionErrors?.map(e => e.message)).toEqual([
      'It is not known whether the last message arrived at "Main" (HTTP_500).',
    ]);
    // A new problem is announced as usual, and the recovery goes out too.
    main.answer.status = 200;
    await check(3, { a: 0, b: 9 });
    await sendQueued();
    expect(main.got.map(({ state }) => state).sort()).toEqual([
      'ALERT',
      'ALERT',
      'OK',
    ]);
    expect((await current()).executionErrors).toEqual([]);
  });

  describe('repeats a message that nobody may have heard', () => {
    it('after one hour, and then once a day', async () => {
      const { check, main } = await setup();
      main.answer.status = 503;
      await check(1, { a: 5 });
      await sendQueued();
      await moveBack(59 * MINUTE);
      await check(2, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(1);
      await moveBack(2 * MINUTE);
      await check(3, { a: 5 });
      await check(4, { a: 5 });
      await sendQueued();
      expect(main.got).toHaveLength(2);
      expect(main.got[1].body).toMatch(
        /Still open since .* The earlier message may not have arrived/,
      );
      expect(main.got[1].id).toBe(main.got[0].id);
      await moveBack(23 * HOUR);
      await check(5, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(2);
      await moveBack(2 * HOUR);
      main.answer.status = 200;
      await check(6, { a: 5 });
      await sendQueued();
      expect(main.got).toHaveLength(3);
      // This one arrived, so it is quiet again.
      await moveBack(48 * HOUR);
      await check(7, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(3);
      expect(
        (await MessageModel.find().sort({ number: 1 })).map(one => one.kind),
      ).toEqual(['problem', 'reminder', 'reminder']);
    });

    it('not if one of two channels has it, or one is still waiting', async () => {
      const { alert, check, main, team } = await setup();
      const second = await receiver();
      const other = await createTestWebhook({
        team: team._id,
        name: 'Second',
        service: WebhookService.Generic,
        url: second.url,
        body: '{"title":"{{title}}"}',
      });
      await Alert.updateOne(
        { _id: alert._id },
        { message: `@webhook-${other.id}` },
      );
      main.answer.status = 503;
      await check(1, { a: 5 });
      await moveBack(48 * HOUR);
      await check(2, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(1);
      await sendQueued();
      await moveBack(48 * HOUR);
      await check(3, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(1);
      expect((await states()).sort()).toEqual([
        'Main uncertain HTTP_503',
        'Second sent',
      ]);
    });

    it('once for a notice of 1,500 groups, and not while its groups are suppressed', async () => {
      const { alert, check, main, team } = await setup();
      const groups = Object.fromEntries(
        Array.from({ length: 1500 }, (_, i) => [`h${i}`, i + 1]),
      );
      main.answer.status = 503;
      await check(1, groups);
      await sendQueued();
      expect(await MessageModel.countDocuments()).toBe(11);
      await moveBack(2 * HOUR);
      const rule = await SuppressionRule.create({
        team: team._id,
        alert: alert._id,
        name: 'Quiet',
        windowMinutes: 60,
      });
      await check(2, groups);
      expect(await MessageModel.countDocuments()).toBe(11);
      await SuppressionRule.deleteOne({ _id: rule._id });
      await check(3, groups);
      const again = await MessageModel.find({ kind: 'reminder' });
      expect(again).toHaveLength(11);
      expect(
        again.filter(one => /groups still open/.test(one.title)),
      ).toHaveLength(1);
    }, 60_000);

    it('not on a channel that was deleted', async () => {
      const { check, current, main, webhook } = await setup();
      main.answer.status = 503;
      await check(1, { a: 5 });
      await sendQueued();
      await moveBack(2 * HOUR);
      await deleteTestWebhook(webhook);
      await check(2, { a: 5 });
      expect(await MessageModel.countDocuments()).toBe(1);
      expect((await current()).executionErrors?.length).toBeGreaterThan(0);
    });
  });

  it('sends at most 11 messages for 340 groups, one for more groups, and one recovery for the rest', async () => {
    const { check, main } = await setup();
    const groups = (count: number, value = 1) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`h${i}`, value + i]),
      );
    await check(1, groups(340));
    await sendQueued();
    expect(main.got).toHaveLength(11);
    expect(await AlertHistory.countDocuments({ fired: true })).toBe(340);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(340);
    // The worst ones get a message of their own.
    const single = main.got.filter(({ title }) => title === '🚨 Denied logins');
    expect(single).toHaveLength(10);
    expect(single.some(({ body }) => body.includes('host:h339'))).toBe(true);
    const together = main.got.find(({ title }) => title.includes('330 groups'));
    expect(together?.body).toContain('... and 310 more');

    main.got.length = 0;
    await check(2, groups(345));
    await sendQueued();
    expect(titles(main)).toEqual(['🚨 Denied logins: 5 more, 335 open now']);

    main.got.length = 0;
    await check(3, { h0: 5 });
    await sendQueued();
    // The combined one waits for its last group.
    expect(main.got).toHaveLength(10);
    await check(4);
    await sendQueued();
    expect(main.got).toHaveLength(11);
    expect(main.got[10]).toMatchObject({
      title: '✅ Denied logins: all groups have ended',
      id: together?.id,
    });
    expect(await NoticeModel.countDocuments({ closedAt: null })).toBe(0);
  }, 60_000);

  it('shortens a check of 1,500 groups and more than 4 MB, and says so', async () => {
    const { check, main } = await setup();
    const minutes = Array.from({ length: 90 }, (_, minute) =>
      Object.fromEntries(
        Array.from({ length: 1500 }, (_, i) => [`h${i}`, i + minute + 1]),
      ),
    );
    await check(0);
    await check(20, ...minutes.slice(0, 20));
    await sendQueued();
    const run = await lastRun();
    expect(run).toMatchObject({
      status: 'completed',
      shortened: { groups: 500 },
    });
    expect(await AlertHistory.countDocuments({ state: 'ALERT' })).toBe(1000);
    expect(main.got).toHaveLength(11);
    expect(main.got.every(({ body }) => body.includes('too large'))).toBe(true);
    // The groups that were left out are one problem of their own.
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1001);
    // They are not treated as recovered while they last.
    await check(21, minutes[21]);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1001);
    await check(22);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);
  }, 120_000);

  it('keeps 1,000 groups with very long names', async () => {
    const { check, main } = await setup();
    // Three bytes for each character, so this is far more than one check may save.
    const names = Array.from(
      { length: 1000 },
      (_, i) => `${'名'.repeat(10_000)}${i}`,
    );
    await check(1, Object.fromEntries(names.map((name, i) => [name, i + 1])));
    expect((await lastRun())?.status).toBe('completed');
    expect(await AlertHistory.countDocuments({ state: 'ALERT' })).toBe(1000);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1000);
    await sendQueued();
    expect(main.got).toHaveLength(11);
    // The short names are the same on the next check.
    await check(2, Object.fromEntries(names.map(name => [name, 5])));
    expect(await ProblemModel.countDocuments()).toBe(1000);
    expect(await MessageModel.countDocuments()).toBe(11);
  }, 120_000);

  it('saves and sends in the first check when no search for samples ever answers', async () => {
    const { check, client, main } = await setup();
    const waiting: ((reason: Error) => void)[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms =>
        timeout(ms === MESSAGE_SEARCHES_MS ? 2500 : ms),
      );
    const renew = lifecycle.renewDetectionExecution;
    jest
      .spyOn(lifecycle, 'renewDetectionExecution')
      .mockImplementationOnce(async claim => {
        // The search of the check itself has used up nearly all of its time.
        await DetectionExecutionLease.updateOne(
          { _id: claim.leaseId },
          { until: new Date(Date.now() + 1500) },
        );
        await renew(claim);
        jest
          .spyOn(client, 'query')
          .mockImplementation(
            () => new Promise((_resolve, reject) => waiting.push(reject)),
          );
      });
    await check(
      1,
      Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [`h${i}`, i + 1]),
      ),
    );
    // The process shares lookups that are still running, so without this every
    // later test would wait for this one. A real client gives up by itself.
    for (const giveUp of waiting) giveUp(new Error('The search was given up'));
    expect((await lastRun())?.status).toBe('completed');
    await sendQueued();
    expect(main.got).toHaveLength(10);
    for (const { body } of main.got)
      expect(body).toContain('because they could not be read');
    expect(waiting.length).toBeGreaterThan(0);
  });

  it('tells nobody of a problem that begins and ends in one check while the alert is silenced', async () => {
    const { alert, check, current } = await setup();
    const save = provider.updateAlertState.bind(provider);
    jest
      .spyOn(provider, 'updateAlertState')
      .mockImplementationOnce(async (...args) => {
        await Alert.updateOne(
          { _id: alert._id },
          { silenced: { at: new Date(), until: new Date(Date.now() + HOUR) } },
        );
        await save(...args);
      });
    await check(2, { a: 5 }, { a: 0 });
    expect((await lastRun())?.status).toBe('completed');
    expect(await MessageModel.countDocuments()).toBe(0);
    expect(await NoticeModel.countDocuments()).toBe(0);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);
    expect((await current()).executionErrors ?? []).toEqual([]);
  });

  it('looks again when the open problems changed during the check', async () => {
    const { alert, check, current } = await setup();
    await check(1, { a: 5 });
    const save = provider.updateAlertState.bind(provider);
    jest
      .spyOn(provider, 'updateAlertState')
      .mockImplementationOnce(async (...args) => {
        // Turned off for a moment, and just then the problems were ended.
        await Alert.updateOne({ _id: alert._id }, { enabled: false });
        await endUncheckedProblems();
        await Alert.updateOne({ _id: alert._id }, { enabled: true });
        await save(...args);
      });
    await check(2, { a: 5 });
    expect((await lastRun())?.status).toBe('failed');
    expect((await current()).executionErrors?.[0]?.message).toContain(
      'the next one looks again',
    );
    await check(3, { a: 5 }, { a: 5 });
    expect((await lastRun())?.status).toBe('completed');
    expect((await current()).executionErrors ?? []).toEqual([]);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1);
  });

  it('announces after a silence what is still there, and tells nobody of the rest', async () => {
    const { alert, check, main } = await setup();
    await check(1, { a: 5 });
    await Alert.updateOne(
      { _id: alert._id },
      { silenced: { at: new Date(), until: new Date(Date.now() + HOUR) } },
    );
    await check(2, { a: 5, b: 5, c: 5 });
    // A recovery goes to those who heard of the problem, also in a silence.
    await check(3, { b: 5 });
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
    await Alert.updateOne({ _id: alert._id }, { $unset: { silenced: 1 } });
    await check(4, { b: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(3);
    expect(main.got[2].body).toContain('host:b');
  });

  it('holds back a group that a suppression rule covers, and nothing else', async () => {
    const { alert, check, main, team } = await setup();
    await SuppressionRule.create({
      team: team._id,
      alert: alert._id,
      name: 'Quiet',
      windowMinutes: 5,
    });
    await check(1, { a: 5 });
    await check(2, { a: 0 });
    await check(3, { a: 5, b: 5 });
    await sendQueued();
    expect(
      main.got.map(({ state, body }) => [state, /host:(\w)/.exec(body)?.[1]]),
    ).toEqual([
      ['ALERT', 'a'],
      ['OK', 'a'],
      ['ALERT', 'b'],
    ]);
    expect(
      await AlertHistory.findOne({ group: 'host:a' })
        .sort({ createdAt: -1 })
        .lean(),
    ).toMatchObject({ suppressed: true, fired: false });
    // Still there when the time is over, so it is announced then.
    for (const minute of [4, 5, 6]) await check(minute, { a: 5, b: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(4);
    expect(main.got[3].body).toContain('host:a');
  });

  it('sends on a working channel while another is dead', async () => {
    const { alert, check, main, team } = await setup();
    const dead = await createTestWebhook({
      team: team._id,
      name: 'Dead',
      service: WebhookService.Generic,
      url: await deadUrl(),
      body: '{}',
    });
    await Alert.updateOne(
      { _id: alert._id },
      { message: `@webhook-${dead.id}` },
    );
    await check(1, { a: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(1);
    expect(
      await DeliveryModel.findOne({ channelName: 'Dead' }).lean(),
    ).toMatchObject({
      state: 'queued',
      attempts: 1,
      resultCode: 'ECONNREFUSED',
    });
    // The recovery waits only on the dead channel.
    await check(2, { a: 0 });
    await sendQueued();
    expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
  });

  it('says on the rule that a refused message did not arrive, until the problem is over', async () => {
    const { check, current, main } = await setup();
    const errors = async () =>
      (await current()).executionErrors?.map(({ type, message }) => [
        type,
        message,
      ]);
    main.answer.status = 404;
    await check(1, { a: 5 });
    await sendQueued();
    expect(await states()).toEqual(['Main failed HTTP_404']);
    await check(2, { a: 5 });
    expect(await errors()).toEqual([
      [
        AlertErrorType.WEBHOOK_ERROR,
        'The last message did not arrive at "Main" (HTTP_404).',
      ],
    ]);
    await check(3, { a: 0 });
    expect(await errors()).toEqual([]);
  });

  it('chooses the channels for each group, and reports a mention that leads nowhere', async () => {
    const { alert, check, current, main, team } = await setup();
    const second = await receiver();
    await createTestWebhook({
      team: team._id,
      name: 'team-b',
      service: WebhookService.Generic,
      url: second.url,
      body: '{"title":"{{title}}","body":"{{body}}"}',
    });
    await Alert.updateOne(
      { _id: alert._id },
      {
        message:
          'Look at it. {{#is_match "attributes.host" "b"}} @webhook-team-{{attributes.host}} {{/is_match}} @webhook-nobody',
      },
    );
    await check(1, { a: 5, b: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(2);
    expect(main.got[0].body).toContain('Look at it.');
    expect(second.got).toHaveLength(1);
    expect(second.got[0].body).toContain('host:b');
    expect((await current()).executionErrors).toHaveLength(1);
  });

  it('sends the plain text if the text of the alert has a mistake', async () => {
    const { alert, check, current, main } = await setup();
    await Alert.updateOne({ _id: alert._id }, { message: '{{#if open}} x' });
    await check(1, { a: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(1);
    expect((await current()).executionErrors).toHaveLength(1);
  });

  it('keeps the problems of an alert without a channel, and announces them once it has one', async () => {
    const { alert, check, main } = await setup({ channel: { type: null } });
    await check(1, { a: 5 });
    expect(await ProblemModel.countDocuments()).toBe(1);
    expect(await MessageModel.countDocuments()).toBe(0);
    const [webhook] = (await provider.getWebhooks(String(alert.team))).values();
    await Alert.updateOne(
      { _id: alert._id },
      { channel: { type: 'webhook', webhookId: webhook.id } },
    );
    await check(2, { a: 5 });
    await sendQueued();
    expect(main.got).toHaveLength(1);
  });

  describe('an alert that changes while a message waits', () => {
    it('sends to the channel that the problem was announced on', async () => {
      const { alert, check, main, team } = await setup();
      await check(1, { a: 5 });
      const second = await receiver();
      const other = await createTestWebhook({
        team: team._id,
        name: 'Second',
        service: WebhookService.Generic,
        url: second.url,
        body: '{"state":"{{state}}"}',
      });
      await Alert.updateOne(
        { _id: alert._id },
        {
          $set: { channel: { type: 'webhook', webhookId: other.id } },
          $inc: { version: 1 },
        },
      );
      await check(2, { a: 0 });
      await sendQueued();
      expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
      expect(second.got).toEqual([]);
    });

    it.each([
      ['turned off', { enabled: false }],
      ['disabled', { state: AlertState.DISABLED }],
      ['deleted', { tombstonedAt: new Date() }],
    ])('says so when it is %s', async (_, change) => {
      const { alert, check, main } = await setup();
      await check(1, { a: 5 });
      await provider.endUncheckedProblems();
      expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1);
      await Alert.updateOne({ _id: alert._id }, { $set: change });
      await Promise.all([
        provider.endUncheckedProblems(),
        provider.endUncheckedProblems(),
      ]);
      await sendQueued();
      expect(main.got.map(({ state }) => state)).toEqual(['ALERT', 'OK']);
      expect(main.got[1].body).toContain('ClickSec no longer checks this');
      expect(main.got[1].id).toBe(main.got[0].id);
      expect(await ProblemModel.findOne().lean()).toMatchObject({
        closeReason: 'stopped',
      });
    });

    it('says so when its record is gone', async () => {
      const { alert, check, main } = await setup();
      await check(1, { a: 5 });
      await Alert.deleteOne({ _id: alert._id });
      await provider.endUncheckedProblems();
      await sendQueued();
      expect(main.got).toHaveLength(2);
    });

    it('ends the old groups when it groups in another way', async () => {
      const { alert, check, main } = await setup();
      await check(1, { a: 5 });
      await Alert.updateOne(
        { _id: alert._id },
        { $set: { groupBy: 'host, user' }, $inc: { version: 1 } },
      );
      await check(2, { a: 5 });
      await sendQueued();
      expect(main.got.map(({ state }) => state)).toEqual([
        'ALERT',
        'OK',
        'ALERT',
      ]);
      expect(main.got[1].body).toContain('groups its results in another way');
    });
  });

  it('keeps the result, and tells nobody, if the alert is turned off during the check', async () => {
    const { alert, check } = await setup();
    const find = provider.updateAlertState.bind(provider);
    jest
      .spyOn(provider, 'updateAlertState')
      .mockImplementationOnce(async (...args) => {
        await Alert.updateOne({ _id: alert._id }, { enabled: false });
        await find(...args);
      });
    await check(1, { a: 5 });
    expect(await AlertHistory.findOne().lean()).toMatchObject({
      state: AlertState.ALERT,
      fired: false,
    });
    expect(await ProblemModel.countDocuments()).toBe(0);
    expect((await lastRun())?.status).toBe('completed');
  });

  it('checks once and sends once with two evaluators and two senders', async () => {
    const { check, main } = await setup();
    const groups = { a: 5, b: 6, c: 7 };
    await Promise.all([check(1, groups), check(1, groups), check(1, groups)]);
    await Promise.all([sendQueued(), sendQueued()]);
    expect(main.got).toHaveLength(3);
    expect(await ProblemModel.countDocuments()).toBe(3);
    await Promise.all([check(2, {}), check(2, {})]);
    await Promise.all([sendQueued(), sendQueued()]);
    expect(main.got).toHaveLength(6);
  });

  it('loses and repeats nothing when the check stops at any write', async () => {
    const models = [
      Alert,
      AlertHistory,
      DetectionExecution,
      DetectionExecutionLease,
      AttemptModel,
      DeliveryModel,
      MessageModel,
      NoticeModel,
      ProblemModel,
    ];
    let call = 1;
    for (; ; call += 1) {
      let reached = false;
      for (const when of ['before', 'after'] as const) {
        const { check, main } = await setup();
        await check(1, { a: 5 });
        const { stopped } = await stopAt(call, when, models, () =>
          check(2, { b: 6 }),
        );
        reached ||= stopped;
        await DetectionExecutionLease.updateMany({}, { until: new Date(0) });
        // The next check covers the same time if the stopped one saved nothing.
        await check(2, { b: 6 });
        await check(3, { b: 6 });
        await sendQueued();
        expect(
          main.got
            .map(({ state, body }) => `${state} ${/host:(\w)/.exec(body)?.[1]}`)
            .sort(),
        ).toEqual(['ALERT a', 'ALERT b', 'OK a']);
        await clearDBCollections();
      }
      if (!reached) break;
    }
    expect(call).toBeGreaterThan(10);
  }, 180_000);

  it('keeps secrets out of the queue, the findings and the alert', async () => {
    const { check, main, webhook } = await setup();
    main.answer.status = 500;
    await check(1, { a: 5 });
    await sendQueued();
    await changeTestWebhook(webhook, {
      url: await deadUrl(),
    });
    await check(2, { a: 5, b: 5 });
    await sendQueued();
    await check(3, { a: 5, b: 5 });
    const stored = JSON.stringify(
      await Promise.all(
        [
          Alert,
          AlertHistory,
          DetectionExecution,
          AttemptModel,
          DeliveryModel,
          MessageModel,
          NoticeModel,
          ProblemModel,
        ].map(({ collection }) => collection.find().toArray()),
      ),
    );
    expect(stored).toContain('HTTP_500');
    expect(stored).not.toMatch(/SYNTHETICSECRET|127\.0\.0\.1/);
  });
});
