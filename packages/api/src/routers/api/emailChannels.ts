import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  createEmailChannel,
  deleteEmailChannel,
  emailErrorReply,
  listEmailChannels,
  readEmailChannelFor,
  resolveEmailInput,
  updateEmailChannel,
} from '@/controllers/emailChannel';
import { DuplicateNameError } from '@/storage/core';
import { sendEmail } from '@/utils/email/sendEmail';
import { withoutWebhookTracing } from '@/utils/webhookTracing';
import { emailChannelSchema } from '@/utils/zod';

const router = express.Router();

type Message = { message: string };
const NAME_IN_USE = {
  message: 'An email channel with this name already exists',
};
const NOT_FOUND = { message: 'Email channel not found' };

const params = z.object({
  id: z.string().refine(id => mongoose.Types.ObjectId.isValid(id)),
});

router.get(
  '/',
  async (req, res: express.Response<{ data: EmailChannelApiData[] }>, next) => {
    try {
      const team = req.user?.team;
      if (team == null) return res.sendStatus(403);
      res.json({ data: await listEmailChannels(team) });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/',
  validateRequest({ body: emailChannelSchema }),
  async (
    req,
    res: express.Response<{ data: EmailChannelApiData } | Message>,
    next,
  ) => {
    try {
      const team = req.user?.team;
      if (team == null) return res.sendStatus(403);
      res.json({ data: await createEmailChannel(team, req.body) });
    } catch (error) {
      const refused = emailErrorReply(error);
      if (refused) return res.status(refused.status).json(refused.body);
      if (error instanceof DuplicateNameError)
        return res.status(400).json(NAME_IN_USE);
      next(error);
    }
  },
);

router.put(
  '/:id',
  validateRequest({
    params,
    body: emailChannelSchema.extend({ revision: z.number().int().optional() }),
  }),
  async (
    req,
    res: express.Response<{ data: EmailChannelApiData } | Message>,
    next,
  ) => {
    try {
      const team = req.user?.team;
      if (team == null) return res.sendStatus(403);
      const { revision, ...input } = req.body;
      const result = await updateEmailChannel(
        team,
        req.params.id,
        input,
        revision,
      );
      if (result.status === 'not_found') return res.status(404).json(NOT_FOUND);
      if (result.status === 'conflict')
        return res.status(409).json({
          message:
            'Someone else changed this channel in the meantime. Reload the page and try again.',
        });
      res.json({ data: result.channel });
    } catch (error) {
      const refused = emailErrorReply(error);
      if (refused) return res.status(refused.status).json(refused.body);
      if (error instanceof DuplicateNameError)
        return res.status(400).json(NAME_IN_USE);
      next(error);
    }
  },
);

router.delete('/:id', validateRequest({ params }), async (req, res, next) => {
  try {
    const team = req.user?.team;
    if (team == null) return res.sendStatus(403);
    const result = await deleteEmailChannel(team, req.params.id);
    if (result.status === 'referenced')
      return res.status(409).json({
        message: `Cannot delete this channel: ${result.alertCount} alert(s) still use it. Change or remove those alerts first.`,
      });
    if (result.status === 'not_found') return res.status(404).json(NOT_FOUND);
    res.json({});
  } catch (error) {
    next(error);
  }
});

/** Send one test email to each recipient, also for values not saved yet. */
router.post(
  '/test',
  validateRequest({
    body: emailChannelSchema.extend({
      channelId: params.shape.id.optional(),
    }),
  }),
  async (req, res: express.Response<Message>, next) => {
    try {
      const team = req.user?.team;
      if (team == null) return res.sendStatus(403);
      const { channelId, ...input } = req.body;
      const stored = channelId
        ? await readEmailChannelFor(team, channelId, input)
        : undefined;
      if (stored === null) return res.status(404).json(NOT_FOUND);
      const { server, secret } = resolveEmailInput(input, stored);
      // Someone is waiting for the answer, so this is not queued. One press is
      // one message for each person, and none is tried again.
      const sent = await withoutWebhookTracing(() =>
        Promise.allSettled(
          secret.recipients.map(({ id, address }) =>
            sendEmail(server, {
              to: address,
              subject: 'Test email from ClickSec',
              text: 'This is a test. If you can read it, ClickSec can send email with this channel.',
              id: `test-${id}-${new mongoose.Types.ObjectId()}`,
            }),
          ),
        ),
      );
      const failed = sent.filter(one => one.status === 'rejected');
      if (failed.length > 0) {
        const reply = emailErrorReply(failed[0].reason);
        if (reply == null) throw failed[0].reason;
        const count =
          sent.length > 1 ? ` (${failed.length} of ${sent.length} failed)` : '';
        return res
          .status(reply.status)
          .json({ message: `${reply.body.message}${count}` });
      }
      res.json({ message: 'Test email sent' });
    } catch (error) {
      const refused = emailErrorReply(error);
      if (refused) return res.status(refused.status).json(refused.body);
      next(error);
    }
  },
);

export default router;
