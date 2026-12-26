import type {
  WebhookApiData,
  WebhookCreateApiResponse,
  WebhooksApiResponse,
  WebhookTestApiResponse,
  WebhookUpdateApiResponse,
} from '@hyperdx/common-utils/dist/types';
import { WebhookService } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import * as config from '@/config';
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  readWebhookFor,
  resolveMaskedUrl,
  resolveMaskedValues,
  updateWebhook,
  type Webhook,
  webhookErrorReply,
} from '@/controllers/webhook';
import { AlertState } from '@/models/alert';
import { DuplicateNameError } from '@/storage/core';
import { sendWebhook } from '@/utils/sendWebhook';
import { validateWebhookUrl } from '@/utils/validators';
import { isMaskOf } from '@/utils/webhookMask';
import {
  webhookHeaderNameSchema,
  webhookHeaderValueSchema,
  webhookQueryParamKeySchema,
  webhookQueryParamValueSchema,
} from '@/utils/zod';

const router = express.Router();

// API responses hide the address, header values and query values. PUT and
// POST /test accept the hidden form back. See utils/webhookMask.ts.
const toApiData = ({
  team: _team,
  revision,
  createdAt,
  updatedAt,
  ...webhook
}: Webhook): WebhookApiData => ({
  ...webhook,
  // A webhook that is not encrypted yet has no revision to compare.
  ...(revision > 0 && { revision }),
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

router.get(
  '/',
  validateRequest({
    query: z.object({
      service: z.union([
        z.nativeEnum(WebhookService),
        z.nativeEnum(WebhookService).array(),
      ]),
    }),
  }),
  async (req, res: express.Response<WebhooksApiResponse>, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.sendStatus(403);
      }
      const { service } = req.query;
      const services = [service].flat();
      const webhooks = await listWebhooks(teamId);
      res.json({
        data: webhooks
          .filter(webhook => services.includes(webhook.service))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .map(toApiData),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/',
  validateRequest({
    body: z.object({
      body: z.string().optional(),
      description: z.string().optional(),
      headers: z
        .record(webhookHeaderNameSchema, webhookHeaderValueSchema)
        .optional(),
      name: z.string(),
      queryParams: z
        .record(webhookQueryParamKeySchema, webhookQueryParamValueSchema)
        .optional(),
      service: z.nativeEnum(WebhookService),
      url: z.string().url(),
    }),
  }),
  async (
    req,
    res: express.Response<WebhookCreateApiResponse | { message: string }>,
    next,
  ) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.sendStatus(403);
      }
      const { name, service, url, description, queryParams, headers, body } =
        req.body;
      const webhook = await createWebhook(teamId, {
        name,
        service,
        url,
        description,
        queryParams,
        headers,
        body,
      });
      res.json({ data: toApiData(webhook) });
    } catch (err) {
      const refused = webhookErrorReply(err);
      if (refused) return res.status(refused.status).json(refused.body);
      if (err instanceof DuplicateNameError) {
        return res.status(400).json({ message: 'Webhook already exists' });
      }
      next(err);
    }
  },
);

router.put(
  '/:id',
  validateRequest({
    params: z.object({
      id: z.string().refine(val => {
        return mongoose.Types.ObjectId.isValid(val);
      }),
    }),
    body: z.object({
      body: z.string().optional(),
      description: z.string().optional(),
      headers: z
        .record(webhookHeaderNameSchema, webhookHeaderValueSchema)
        .optional(),
      name: z.string(),
      queryParams: z
        .record(webhookQueryParamKeySchema, webhookQueryParamValueSchema)
        .optional(),
      service: z.nativeEnum(WebhookService),
      url: z.string().url(),
      revision: z.number().int().optional(),
    }),
  }),
  async (
    req,
    res: express.Response<WebhookUpdateApiResponse | { message: string }>,
    next,
  ) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.sendStatus(403);
      }
      const { revision, ...input } = req.body;
      const result = await updateWebhook(
        teamId,
        req.params.id,
        input,
        revision,
      );
      if (result.status === 'not_found') {
        return res.status(404).json({ message: 'Webhook not found' });
      }
      if (result.status === 'conflict') {
        return res.status(409).json({
          message:
            'Someone else changed this webhook in the meantime. Reload the page and try again.',
        });
      }

      res.json({ data: toApiData(result.webhook) });
    } catch (err) {
      const refused = webhookErrorReply(err);
      if (refused) return res.status(refused.status).json(refused.body);
      if (err instanceof DuplicateNameError) {
        return res.status(400).json({
          message: 'A webhook with this service and name already exists',
        });
      }
      next(err);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({
    params: z.object({
      id: z.string().refine(val => {
        return mongoose.Types.ObjectId.isValid(val);
      }),
    }),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.sendStatus(403);
      }

      const result = await deleteWebhook(teamId, req.params.id);
      if (result.status === 'referenced') {
        return res.status(409).json({
          message: `Cannot delete webhook: ${result.alertCount} alert(s) still reference it. Please update or remove those alerts first.`,
        });
      }
      // Respond 200 even on a missing id, preserving the prior behavior here.
      res.json({});
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/test',
  validateRequest({
    body: z.object({
      body: z.string().optional(),
      headers: z
        .record(webhookHeaderNameSchema, webhookHeaderValueSchema)
        .optional(),
      queryParams: z
        .record(webhookQueryParamKeySchema, webhookQueryParamValueSchema)
        .optional(),
      service: z.nativeEnum(WebhookService),
      url: z.string().url(),
      webhookId: z
        .string()
        .refine(val => mongoose.Types.ObjectId.isValid(val))
        .optional(),
    }),
  }),
  async (req, res: express.Response<WebhookTestApiResponse>, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.sendStatus(403);
      }

      const { service, webhookId, body } = req.body;
      let { url, queryParams, headers } = req.body;

      // When testing an existing webhook, resolve masked/redacted values
      // only when the submitted URL still points at the stored destination.
      // This prevents exfiltrating stored secrets to an attacker-controlled URL.
      if (webhookId) {
        const existing = await readWebhookFor(teamId, webhookId, req.body);
        if (!existing) {
          return res.status(404).json({ message: 'Webhook not found' });
        }
        const plain = existing.secret;
        const urlMatchesStored = url === plain.url || isMaskOf(url, plain.url);
        if (urlMatchesStored) {
          url = plain.url ?? url;
          headers = headers
            ? resolveMaskedValues(plain.headers, headers)
            : plain.headers;
          queryParams = queryParams
            ? resolveMaskedValues(plain.queryParams, queryParams)
            : plain.queryParams;
        }
      }

      // A mask left at this point does not belong to the webhook being tested.
      resolveMaskedUrl(url);
      validateWebhookUrl({ service, url });

      const testWebhook = {
        // Lets a failure in the log be matched to the saved webhook.
        _id: webhookId ?? 'test',
        team: teamId.toString(),
        service,
        url,
        queryParams,
        headers,
        body,
      };

      // Send test message
      const testMessage = {
        hdxLink: config.FRONTEND_URL,
        title: 'Test Webhook from ClickSec',
        body: 'This is a test message to verify your webhook configuration is working correctly.',
        startTime: Date.now(),
        endTime: Date.now(),
        state: AlertState.INSUFFICIENT_DATA,
        eventId: 'test-event-id',
      };

      // Sent from here and not through the queue: someone is waiting for the
      // answer, and the address may be one that has not been saved. One press
      // is one message, so it is not tried again.
      await sendWebhook(testWebhook, testMessage, { singleAttempt: true });

      res.json({
        message: 'Test webhook sent successfully',
      });
    } catch (err) {
      const refused = webhookErrorReply(err);
      if (refused) return res.status(refused.status).json(refused.body);
      next(err);
    }
  },
);

export default router;
