import { readFile, unlink, writeFile } from 'node:fs/promises';

import { WebhookService } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import {
  createWebhook,
  deleteWebhook,
  getTeamWebhooks,
  listWebhooks,
  openWebhook,
  updateWebhook,
} from '@/controllers/webhook';
import { getServer } from '@/fixtures';
import { AlertState } from '@/models/alert';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import { rotatePipelineRecipientKey } from '@/pipelines/secrets';
import {
  convertStoredWebhooks,
  deleteUnusedSecrets,
  restorePlainWebhooks,
} from '@/storage/channels/allTeams';
import { LegacyWebhookModel } from '@/storage/channels/legacyWebhooks';
import { ChannelModel } from '@/storage/channels/model';
import { DuplicateNameError, teamIdOf } from '@/storage/core';
import {
  deleteOwnedSecret,
  deleteSecretsOfOwner,
} from '@/storage/pipelineSecrets';
import {
  deleteOwnedSecrets,
  listOwnedSecretIds,
} from '@/storage/pipelineSecrets/allTeams';
import { installTestSecretStore } from '@/testSupport/secretStore';
import { stopAt } from '@/testSupport/stopAtWrite';
import { handleSendGenericWebhook } from '@/utils/sendWebhook';

const SECRET = 'SYNTHETICSECRET';
const MODELS: mongoose.Model<any>[] = [
  LegacyWebhookModel,
  ChannelModel,
  PipelineSecretModel,
];
const ObjectId = mongoose.Types.ObjectId;
const team = new ObjectId();
const otherTeam = new ObjectId();

const db = () => mongoose.connection.db;
const webhooks = () => db().collection('webhooks');

// As release 0.5.0-dev.9 stored them.
const plainRecord = (fields: Record<string, unknown> = {}) => {
  const now = new Date('2026-01-02T03:04:05.678Z');
  return {
    _id: new ObjectId(),
    team,
    service: 'generic',
    name: 'Generic',
    url: `https://example.com/${SECRET}-path?key=${SECRET}-inline`,
    description: 'Synthetic',
    headers: { Authorization: `Bearer ${SECRET}-header` },
    queryParams: { token: `${SECRET}-query` },
    body: '{"text":"{{title}}"}',
    createdAt: now,
    updatedAt: now,
    __v: 0,
    ...fields,
  };
};
const oneOfEach = () => [
  plainRecord(),
  plainRecord({
    service: 'slack',
    name: 'Slack',
    url: `https://hooks.slack.com/services/T0/B0/${SECRET}-slack`,
    headers: undefined,
    queryParams: undefined,
    body: undefined,
    description: undefined,
  }),
  plainRecord({
    service: 'incidentio',
    name: 'Incident',
    url: `https://api.incident.io/v2/alert_events/http/Z?token=${SECRET}-io`,
    team: otherTeam,
  }),
];
type PlainRecord = ReturnType<typeof plainRecord>;

const store = async (records: PlainRecord[]) => {
  await webhooks().insertMany(records, { ignoreUndefined: true });
  return records;
};

const targetOf = (record: PlainRecord) => ({
  _id: record._id.toString(),
  team: record.team.toString(),
  service: record.service,
  url: record.url,
  headers: record.headers,
  queryParams: record.queryParams,
  body: record.body,
});

const expectUsable = async (records: PlainRecord[]) => {
  for (const record of records) {
    const id = record._id.toString();
    expect(await openWebhook(record.team, id)).toEqual(targetOf(record));
    const listed = await listWebhooks(record.team);
    expect(listed.filter(item => item._id === id)).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  }
};

/** The collections, in the whole database, that contain a made-up secret. */
const collectionsWithSecrets = async () => {
  const found: string[] = [];
  for (const { name } of await db().listCollections().toArray()) {
    // The bytes as MongoDB sent them.
    const records = await db()
      .collection(name)
      .find({}, { raw: true })
      .toArray();
    if (records.some(record => (record as unknown as Buffer).includes(SECRET)))
      found.push(name);
  }
  return found;
};

const expectConverted = async (records: PlainRecord[]) => {
  await expectUsable(records);
  expect(await collectionsWithSecrets()).toEqual([]);
  expect(await ChannelModel.countDocuments()).toBe(records.length);
  await deleteUnusedSecrets(new Date(Date.now() + 1000));
  expect(await PipelineSecretModel.countDocuments()).toBe(records.length);
};

const input = {
  name: 'Mine',
  service: WebhookService.Generic,
  url: `https://example.com/${SECRET}-new`,
  headers: { 'X-Key': `${SECRET}-new-header` },
};

describe('encrypted notification channels', () => {
  const server = getServer();
  let keyStore: Awaited<ReturnType<typeof installTestSecretStore>>;

  beforeAll(() => server.start());
  beforeEach(async () => {
    keyStore = await installTestSecretStore();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(() => server.stop());

  /** Take the private key away. Returns a function that puts it back. */
  const removeKey = async () => {
    const { privatePath } = await keyStore.keys.getActiveRecipient();
    const key = await readFile(privatePath);
    await unlink(privatePath);
    return () => writeFile(privatePath, key, { mode: 0o600 });
  };

  describe('converting stored webhooks', () => {
    it('keeps the id and every value, and leaves no plain text', async () => {
      const records = await store(oneOfEach());
      expect(await collectionsWithSecrets()).toEqual(['webhooks']);

      expect(await convertStoredWebhooks()).toEqual({
        converted: 3,
        failed: 0,
      });

      await expectConverted(records);
      expect(await ChannelModel.findById(records[0]._id).lean()).toMatchObject({
        name: 'Generic',
        description: 'Synthetic',
        enabled: true,
        createdAt: records[0].createdAt,
        updatedAt: records[0].updatedAt,
        revision: 1,
      });
      expect(await webhooks().findOne({ _id: records[0]._id })).toEqual({
        _id: records[0]._id,
        team,
        service: 'generic',
        name: 'Generic',
        createdAt: records[0].createdAt,
        updatedAt: records[0].updatedAt,
        convertedAt: expect.any(Date),
        __v: 0,
      });
    });

    it('does nothing the second time', async () => {
      const records = await store(oneOfEach());
      await convertStoredWebhooks();
      const all = () => Promise.all(MODELS.map(m => m.find().lean()));
      const before = await all();

      expect(await convertStoredWebhooks()).toEqual({
        converted: 0,
        failed: 0,
      });
      expect(await all()).toEqual(before);
      await expectConverted(records);
    });

    it('converts a webhook that has no address or dates', async () => {
      const [record] = await store([
        plainRecord({
          url: undefined,
          headers: {},
          queryParams: undefined,
          createdAt: undefined,
          updatedAt: undefined,
        }),
      ]);
      expect(await convertStoredWebhooks()).toMatchObject({ converted: 1 });
      const [shown] = await listWebhooks(team);
      expect(shown).toMatchObject({ _id: record._id.toString() });
      expect(shown).not.toHaveProperty('url');
    });

    it.each(['before', 'after'] as const)(
      'can stop just %s any database call and finish at the next start',
      async when => {
        let call = 1;
        for (; ; call += 1) {
          const records = await store([plainRecord()]);
          const { stopped } = await stopAt(
            call,
            when,
            MODELS,
            convertStoredWebhooks,
          );
          // Alerts must work in between.
          await expectUsable(records);
          await convertStoredWebhooks();
          await expectConverted(records);
          await Promise.all(MODELS.map(m => m.collection.deleteMany({})));
          if (!stopped) break;
        }
        // It must have stopped at every step, not only at the first few.
        expect(call).toBeGreaterThan(8);
      },
    );

    it('can be done by several processes at once', async () => {
      for (let round = 0; round < 10; round += 1) {
        const records = await store(oneOfEach());
        const results = await Promise.all(
          [1, 2, 3].map(() => convertStoredWebhooks()),
        );
        // None of them reports a problem.
        expect(results.map(result => result.failed)).toEqual([0, 0, 0]);
        await expectConverted(records);
        await Promise.all(MODELS.map(m => m.collection.deleteMany({})));
      }
    });

    it('leaves webhooks as they are while the key is missing', async () => {
      const records = await store(oneOfEach());
      const before = await webhooks().find().toArray();
      const putBack = await removeKey();

      expect(await convertStoredWebhooks()).toEqual({
        converted: 0,
        failed: 3,
      });
      expect(await webhooks().find().toArray()).toEqual(before);
      expect(await ChannelModel.countDocuments()).toBe(0);
      expect(await PipelineSecretModel.countDocuments()).toBe(0);
      await expectUsable(records);

      await putBack();
      await convertStoredWebhooks();
      await expectConverted(records);
    });

    it('does not bring back a webhook that is deleted meanwhile', async () => {
      const [record] = await store([plainRecord()]);
      const create = ChannelModel.collection.insertOne.bind(
        ChannelModel.collection,
      );
      jest
        .spyOn(ChannelModel.collection, 'insertOne')
        .mockImplementationOnce((async (...args: any[]) => {
          const id = record._id.toString();
          expect(await deleteWebhook(team, id)).toEqual({ status: 'ok' });
          return (create as any)(...args);
        }) as any);
      await convertStoredWebhooks();
      for (const model of MODELS) expect(await model.countDocuments()).toBe(0);
    });

    it('converts again what an older release changed afterwards', async () => {
      const [record] = await store([plainRecord()]);
      await convertStoredWebhooks();
      const changed = {
        name: 'Changed there',
        url: `https://example.com/${SECRET}-older`,
        headers: { 'X-Other': `${SECRET}-older` },
        updatedAt: new Date(),
      };
      await webhooks().updateOne({ _id: record._id }, { $set: changed });

      await convertStoredWebhooks();

      expect(await listWebhooks(team)).toMatchObject([
        { name: 'Changed there', revision: 2 },
      ]);
      expect(await openWebhook(team, record._id.toString())).toMatchObject({
        url: changed.url,
        headers: changed.headers,
      });
      expect(await collectionsWithSecrets()).toEqual([]);
    });

    describe('when an older release changes a webhook that is being converted', () => {
      const newer = (name: string) => ({
        name,
        url: `https://example.com/${SECRET}-${name}`,
        headers: { 'X-Other': `${SECRET}-${name}` },
        queryParams: {},
        updatedAt: new Date(),
      });
      type Newer = ReturnType<typeof newer>;
      const changeThere = (record: PlainRecord, change: Newer) =>
        webhooks().updateOne({ _id: record._id }, { $set: change });

      /** Send as an alert does, and return where it went. */
      const alertGoesTo = async (record: PlainRecord) => {
        const fetched = jest
          .spyOn(global, 'fetch')
          .mockReset()
          .mockResolvedValue(new Response('ok'));
        const found = await getTeamWebhooks(record.team);
        const id = record._id.toString();
        const target = found.has(id)
          ? await openWebhook(record.team, id)
          : null;
        if (target == null) throw new Error('The alert found no webhook');
        await handleSendGenericWebhook(target, {
          hdxLink: 'https://clicksec.example.com',
          title: 'Synthetic',
          body: 'Synthetic',
          startTime: 0,
          endTime: 1,
          eventId: 'synthetic',
          state: AlertState.ALERT,
        });
        expect(fetched).toHaveBeenCalledTimes(1);
        const [url, options] = fetched.mock.calls[0];
        expect(options?.headers).toMatchObject(
          (await webhooks().findOne({ _id: record._id }))?.headers ?? {},
        );
        return url;
      };

      /** The channel is stored, but the start stops before the plain values go. */
      const interruptedStart = () => {
        jest
          .spyOn(LegacyWebhookModel.collection, 'updateOne')
          .mockImplementationOnce(((...args: any[]) =>
            args.at(-1)(new Error('The process stopped here'))) as any);
        return convertStoredWebhooks();
      };

      const expectCurrent = async (record: PlainRecord, change: Newer) => {
        expect(await listWebhooks(team)).toMatchObject([{ name: change.name }]);
        expect(await alertGoesTo(record)).toBe(change.url);
      };
      const expectSettled = async (record: PlainRecord, change: Newer) => {
        await expectCurrent(record, change);
        expect(await collectionsWithSecrets()).toEqual([]);
        await deleteUnusedSecrets(new Date(Date.now() + 1000));
        expect(await PipelineSecretModel.countDocuments()).toBe(1);
        expect(await convertStoredWebhooks()).toEqual({
          converted: 0,
          failed: 0,
        });
      };

      it('uses the new address after an interrupted start', async () => {
        const [record] = await store([plainRecord()]);
        await interruptedStart();
        expect(await ChannelModel.countDocuments()).toBe(1);
        const change = newer('second');
        await changeThere(record, change);

        await expectCurrent(record, change);
        expect(await convertStoredWebhooks()).toEqual({
          converted: 1,
          failed: 0,
        });
        await expectSettled(record, change);
      });

      it('uses the new address when it changes after the copy was made', async () => {
        const [record] = await store([plainRecord()]);
        const change = newer('second');
        const real = LegacyWebhookModel.collection.updateOne.bind(
          LegacyWebhookModel.collection,
        );
        jest
          .spyOn(LegacyWebhookModel.collection, 'updateOne')
          .mockImplementationOnce((async (...args: any[]) => {
            await changeThere(record, change);
            return (real as any)(...args);
          }) as any);

        expect(await convertStoredWebhooks()).toEqual({
          converted: 1,
          failed: 0,
        });
        await expectSettled(record, change);
      });

      it('uses the last address when it changes again and again', async () => {
        const [record] = await store([plainRecord()]);
        for (const name of ['second', 'third', 'fourth']) {
          await interruptedStart();
          const change = newer(name);
          await changeThere(record, change);
          await expectCurrent(record, change);
        }
        const last = newer('last');
        await changeThere(record, last);
        await convertStoredWebhooks();
        await expectSettled(record, last);
      });

      it('keeps an edit made here after the change there', async () => {
        const [record] = await store([plainRecord()]);
        const id = record._id.toString();
        await interruptedStart();
        await changeThere(record, newer('second'));
        // Read before the edit, so that nothing is lost without a conflict.
        const [shown] = await listWebhooks(team);
        await expect(
          updateWebhook(team, id, input, shown.revision),
        ).resolves.toMatchObject({ status: 'ok' });
        // The plain copy that was left behind is older now.
        await webhooks().updateOne(
          { _id: record._id },
          {
            $set: {
              url: record.url,
              updatedAt: new Date('2026-01-02T03:04:05.678Z'),
            },
          },
        );
        expect(await openWebhook(team, id)).toMatchObject({ url: input.url });
        expect(await convertStoredWebhooks()).toMatchObject({ failed: 0 });
        expect(await openWebhook(team, id)).toMatchObject({ url: input.url });
        expect(await collectionsWithSecrets()).toEqual([]);
      });

      it('refuses an edit here that has not seen the change there', async () => {
        const [record] = await store([plainRecord()]);
        await convertStoredWebhooks();
        const [{ revision }] = await listWebhooks(team);
        const change = newer('second');
        await changeThere(record, change);
        await expectCurrent(record, change);
        expect(
          await updateWebhook(team, record._id.toString(), input, revision),
        ).toEqual({ status: 'conflict' });
        await expectCurrent(record, change);
      });

      it('restores the new address when going back', async () => {
        const [record] = await store([plainRecord()]);
        await interruptedStart();
        const change = newer('second');
        await changeThere(record, change);
        await restorePlainWebhooks();
        expect(await webhooks().find().toArray()).toMatchObject([change]);
        expect(await ChannelModel.countDocuments()).toBe(0);
        expect(await PipelineSecretModel.countDocuments()).toBe(0);
      });
    });

    it('keeps a waiting webhook usable when its name was taken', async () => {
      const created = await createWebhook(team, { ...input, name: 'Generic' });
      const [record] = await store([plainRecord()]);
      expect(await convertStoredWebhooks()).toMatchObject({ failed: 1 });
      await expectUsable([record]);
      expect(await openWebhook(team, created._id)).not.toBeNull();
    });

    it('can edit, rename and delete a webhook that is still waiting', async () => {
      const [record] = await store([plainRecord()]);
      const id = record._id.toString();
      await expect(
        createWebhook(team, { ...input, name: 'Generic' }),
      ).rejects.toThrow(DuplicateNameError);
      expect(await updateWebhook(team, id, input, 0)).toMatchObject({
        status: 'ok',
        webhook: { _id: id, name: 'Mine', revision: 2 },
      });
      expect(await openWebhook(team, id)).toMatchObject({
        url: input.url,
        headers: input.headers,
      });
      expect(await convertStoredWebhooks()).toMatchObject({ converted: 0 });
      expect(await collectionsWithSecrets()).toEqual([]);
      expect(await deleteWebhook(team, id)).toEqual({ status: 'ok' });
      for (const model of MODELS) expect(await model.countDocuments()).toBe(0);
    });
  });

  describe('secrets', () => {
    it('refuses to save without the key, and stores nothing', async () => {
      const existing = await createWebhook(team, { ...input, name: 'Old' });
      const before = await Promise.all(MODELS.map(m => m.find().lean()));
      const putBack = await removeKey();

      await expect(createWebhook(team, input)).rejects.toMatchObject({
        code: 'KEY_UNAVAILABLE',
        message: expect.stringContaining('Nothing was saved'),
      });
      await expect(
        updateWebhook(team, existing._id, { ...input, name: 'New' }),
      ).rejects.toMatchObject({ code: 'KEY_UNAVAILABLE' });
      await expect(openWebhook(team, existing._id)).rejects.toMatchObject({
        code: 'SECRET_UNREADABLE',
      });
      // Lists do not need the key.
      expect(await listWebhooks(team)).toMatchObject([{ name: 'Old' }]);
      expect(await Promise.all(MODELS.map(m => m.find().lean()))).toEqual(
        before,
      );
      expect(await collectionsWithSecrets()).toEqual([]);

      await putBack();
      expect(await openWebhook(team, existing._id)).toMatchObject({
        url: input.url,
      });
    });

    it('can be repaired by entering everything again if the key is lost', async () => {
      const { _id } = await createWebhook(team, input);
      await installTestSecretStore();
      await expect(
        updateWebhook(team, _id, { ...input, headers: { 'X-Key': '****' } }),
      ).rejects.toMatchObject({ code: 'SECRET_UNREADABLE' });
      expect(await updateWebhook(team, _id, input)).toMatchObject({
        status: 'ok',
      });
      expect(await openWebhook(team, _id)).toMatchObject({ url: input.url });
    });

    it('survives a key rotation', async () => {
      const records = await store(oneOfEach());
      await convertStoredWebhooks();
      const keyIds = () => PipelineSecretModel.distinct('keyId');
      const before = await keyIds();
      await rotatePipelineRecipientKey();
      const after = await keyIds();
      expect(after).toHaveLength(1);
      expect(after).not.toEqual(before);
      await expectConverted(records);
      const id = records[0]._id.toString();
      expect(await updateWebhook(team, id, input)).toMatchObject({
        status: 'ok',
      });
      expect(await openWebhook(team, id)).toMatchObject({ url: input.url });
    });

    it.each([
      ['another channel', { 'owner.channelId': new ObjectId() }],
      ['an earlier revision', { 'owner.revision': 7 }],
      ['another kind of owner', { 'owner.kind': 'connection' }],
      ['nobody', { owner: null }],
    ])('refuses a secret that belongs to %s', async (_whose, owner) => {
      const { _id } = await createWebhook(team, input);
      await PipelineSecretModel.collection.updateMany({}, { $set: owner });
      await expect(openWebhook(team, _id)).rejects.toMatchObject({
        code: 'SECRET_UNREADABLE',
      });
    });

    it('refuses the secret of another team', async () => {
      const { _id } = await createWebhook(team, input);
      await PipelineSecretModel.collection.updateMany(
        {},
        { $set: { team: otherTeam } },
      );
      await expect(openWebhook(team, _id)).rejects.toMatchObject({
        code: 'SECRET_UNREADABLE',
      });
    });

    it('removes secrets that no channel uses, but not new ones', async () => {
      const { _id } = await createWebhook(team, input);
      const [secret] = await PipelineSecretModel.collection.find().toArray();
      const unused = { ...secret, _id: new ObjectId(), name: 'unused' };
      const foreign = { ...secret, _id: new ObjectId(), name: 'connection' };
      await PipelineSecretModel.collection.insertMany([
        unused,
        { ...foreign, owner: { kind: 'connection' } },
      ]);
      await deleteUnusedSecrets();
      expect(await PipelineSecretModel.countDocuments()).toBe(3);
      await deleteUnusedSecrets(new Date(Date.now() + 1000));
      expect(await PipelineSecretModel.distinct('name')).toEqual(
        expect.arrayContaining(['connection', secret.name]),
      );
      expect(await PipelineSecretModel.countDocuments()).toBe(2);
      expect(await openWebhook(team, _id)).not.toBeNull();
    });
  });

  it('never deletes a secret of another kind of owner, or of none', async () => {
    const { _id } = await createWebhook(team, input);
    const [secret] = await PipelineSecretModel.collection.find().toArray();
    const { owner, ...withoutOwner } = secret;
    const others = [
      { ...withoutOwner, _id: new ObjectId(), name: 'plain' },
      {
        ...withoutOwner,
        _id: new ObjectId(),
        name: 'connection',
        owner: { ...owner, kind: 'connection' },
      },
    ];
    await PipelineSecretModel.collection.insertMany(others);
    const id = teamIdOf(team);
    const kind = 'notification-channel';
    const later = new Date(Date.now() + 1000);

    expect(await listOwnedSecretIds(kind, later)).toEqual([String(secret._id)]);
    for (const other of others) {
      expect(await deleteOwnedSecret(id, String(other._id), kind)).toBe(false);
    }
    await deleteOwnedSecrets(
      kind,
      others.map(other => String(other._id)),
    );
    expect(await PipelineSecretModel.countDocuments()).toBe(3);
    expect(
      await deleteSecretsOfOwner(id, { kind, channelId: new ObjectId(_id) }),
    ).toBe(1);
    expect((await PipelineSecretModel.distinct('name')).sort()).toEqual([
      'connection',
      'plain',
    ]);
  });

  it("does not reach another team's channel", async () => {
    const { _id } = await createWebhook(otherTeam, input);
    expect(await listWebhooks(team)).toEqual([]);
    expect(await getTeamWebhooks(team)).toEqual(new Map());
    expect(await openWebhook(team, _id)).toBeNull();
    expect(await updateWebhook(team, _id, input)).toEqual({
      status: 'not_found',
    });
    expect(await deleteWebhook(team, _id)).toEqual({ status: 'not_found' });
    expect(await openWebhook(otherTeam, _id)).toMatchObject({ url: input.url });
  });

  describe('editing', () => {
    it('lets one of several edits at the same moment win', async () => {
      const { _id } = await createWebhook(team, input);
      for (let round = 0; round < 10; round += 1) {
        const edits = ['a', 'b', 'c'].map(name => ({
          ...input,
          name,
          url: `https://example.com/${name}-${round}`,
          headers: { 'X-Key': name },
        }));
        const results = await Promise.all(
          edits.map(edit => updateWebhook(team, _id, edit)),
        );
        const won = results.flatMap((result, i) =>
          result.status === 'ok' ? [edits[i]] : [],
        );
        expect(won.length).toBeGreaterThanOrEqual(1);
        // Never the address of one edit with the header of another.
        const [shown] = await listWebhooks(team);
        const last = won.find(edit => edit.name === shown.name);
        expect(await openWebhook(team, _id)).toMatchObject({
          url: last?.url,
          headers: last?.headers,
        });
      }
      expect(await PipelineSecretModel.countDocuments()).toBe(1);
    });

    it('refuses an edit of a version that is no longer the latest', async () => {
      const { _id, revision } = await createWebhook(team, input);
      const edit = (name: string) =>
        updateWebhook(team, _id, { ...input, name }, revision);
      expect(await edit('First')).toMatchObject({ status: 'ok' });
      expect(await edit('Second')).toEqual({ status: 'conflict' });
      expect(await listWebhooks(team)).toMatchObject([{ name: 'First' }]);
    });

    it('clears stored values when the address changes', async () => {
      const { _id } = await createWebhook(team, input);
      const { headers: _headers, ...withoutHeaders } = input;
      await updateWebhook(team, _id, withoutHeaders);
      expect(await openWebhook(team, _id)).toHaveProperty('headers');
      await updateWebhook(team, _id, {
        ...withoutHeaders,
        url: 'https://example.com/moved',
      });
      expect(await openWebhook(team, _id)).not.toHaveProperty('headers');
      // The secret with the old values is gone as well.
      expect(await PipelineSecretModel.countDocuments()).toBe(1);
    });
  });

  describe('restoring plain webhooks', () => {
    it('gives back the records of the older release', async () => {
      const records = await store(oneOfEach());
      const before = await webhooks().find().sort({ _id: 1 }).toArray();
      await convertStoredWebhooks();

      expect(await restorePlainWebhooks()).toEqual({ restored: 3 });

      const after = await webhooks().find().sort({ _id: 1 }).toArray();
      expect(after.map(({ __v, ...rest }) => rest)).toEqual(
        before.map(({ __v, ...rest }) => rest),
      );
      expect(await ChannelModel.countDocuments()).toBe(0);
      expect(await PipelineSecretModel.countDocuments()).toBe(0);
      await convertStoredWebhooks();
      await expectConverted(records);
    });

    it.each(['before', 'after'] as const)(
      'can stop just %s any database call and be run again',
      async when => {
        let call = 1;
        for (; ; call += 1) {
          const records = await store([plainRecord()]);
          await convertStoredWebhooks();
          const { stopped } = await stopAt(
            call,
            when,
            MODELS,
            restorePlainWebhooks,
          );
          await expectUsable(records);
          await restorePlainWebhooks();
          expect(await webhooks().find().toArray()).toMatchObject([
            { _id: records[0]._id, url: records[0].url },
          ]);
          expect(await ChannelModel.countDocuments()).toBe(0);
          await Promise.all(MODELS.map(m => m.collection.deleteMany({})));
          if (!stopped) break;
        }
        expect(call).toBeGreaterThan(6);
      },
    );

    it('changes nothing if one webhook cannot be decrypted', async () => {
      await store(oneOfEach());
      await convertStoredWebhooks();
      const all = () => Promise.all(MODELS.map(m => m.find().lean()));
      const before = await all();
      const putBack = await removeKey();
      await expect(restorePlainWebhooks()).rejects.toMatchObject({
        code: 'SECRET_UNREADABLE',
      });
      expect(await all()).toEqual(before);
      await putBack();
      expect(await restorePlainWebhooks()).toEqual({ restored: 3 });
    });
  });
});
