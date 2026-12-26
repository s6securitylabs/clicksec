import express from 'express';
import { z } from 'zod';

import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  updateWebhook,
  type Webhook,
  webhookErrorReply,
} from '@/controllers/webhook';
import { DuplicateNameError } from '@/storage/core';
import { processRequestWithEnhancedErrors as validateRequest } from '@/utils/enhancedErrors';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';
import {
  getPagination,
  paginationMeta,
  paginationQuerySchema,
} from '@/utils/pagination';
import {
  ExternalWebhook,
  externalWebhookCreateSchema,
  externalWebhookSchema,
  objectIdSchema,
} from '@/utils/zod';

const DUPLICATE_WEBHOOK_MESSAGE =
  'A webhook with this service and name already exists';

// Countable log event (see agent_docs/observability.md): a webhook that was
// written but can't be serialized back to the client. `service` is a
// low-cardinality enum (slack/incidentio/generic).
const webhookSerializationErrorCounter = getCounter(
  'hyperdx.api.webhook.serialization_errors',
  {
    description:
      'Count of webhooks persisted but not serializable for the external API v2 create/update response.',
  },
);

// Shared handling for the (verified-unreachable-today) case where the write
// committed but formatExternalWebhook returned undefined — i.e. a WebhookService
// value that externalWebhookSchema does not cover. This is not a rejected
// request: log it distinctly from a validation error, emit the metric, and
// return the persisted id so the client knows the resource exists and can
// reconcile rather than assuming the create/update failed.
function respondPersistedButUnserializable(
  res: express.Response,
  webhook: Webhook,
) {
  logger.error({
    message:
      'Webhook persisted but could not be serialized for the external API response',
    webhookId: webhook._id,
    service: webhook.service,
  });
  webhookSerializationErrorCounter.add(1, { service: String(webhook.service) });
  return res.status(500).json({
    message: 'Webhook was saved but could not be serialized for the response',
    id: webhook._id,
  });
}

function formatExternalWebhook(webhook: Webhook): ExternalWebhook | undefined {
  // Parse using the externalWebhookSchema to strip out any fields not defined in the schema
  const parseResult = externalWebhookSchema.safeParse({
    ...webhook,
    id: webhook._id,
    updatedAt: webhook.updatedAt.toISOString(),
    createdAt: webhook.createdAt.toISOString(),
  });
  if (parseResult.success) {
    return parseResult.data;
  }

  // Log only identifiers and the error, never the webhook itself.
  logger.error(
    {
      webhookId: webhook._id,
      service: webhook.service,
      error: parseResult.error,
    },
    'Failed to parse webhook using externalWebhookSchema:',
  );

  return undefined;
}

/**
 * @openapi
 * components:
 *   schemas:
 *     SlackWebhook:
 *       type: object
 *       required:
 *         - id
 *         - name
 *         - service
 *         - updatedAt
 *         - createdAt
 *       properties:
 *         id:
 *           type: string
 *           description: Webhook ID
 *           example: 507f1f77bcf86cd799439011
 *         name:
 *           type: string
 *           description: Webhook name
 *           example: Production Alerts
 *         service:
 *           type: string
 *           enum: [slack]
 *           description: Webhook service type
 *           example: slack
 *         url:
 *           type: string
 *           description: Slack incoming webhook URL. Masked, because the address is a secret. Only its origin is shown, followed by `/****`.
 *           example: https://hooks.slack.com/****
 *         description:
 *           type: string
 *           description: Webhook description, shown in the UI
 *           example: "Sends critical alerts to the #incidents channel"
 *         updatedAt:
 *           type: string
 *           format: date-time
 *           description: Last update timestamp
 *           example: "2025-06-15T10:30:00.000Z"
 *         createdAt:
 *           type: string
 *           format: date-time
 *           description: Creation timestamp
 *           example: "2025-01-01T00:00:00.000Z"
 *     IncidentIOWebhook:
 *       type: object
 *       required:
 *         - id
 *         - name
 *         - service
 *         - updatedAt
 *         - createdAt
 *       properties:
 *         id:
 *           type: string
 *           description: Webhook ID
 *           example: 507f1f77bcf86cd799439012
 *         name:
 *           type: string
 *           description: Webhook name
 *           example: Incident Response
 *         service:
 *           type: string
 *           enum: [incidentio]
 *           description: Webhook service type
 *           example: incidentio
 *         url:
 *           type: string
 *           description: incident.io alert event HTTP source URL. Masked, because the address is a secret. Only its origin is shown, followed by `/****`.
 *           example: https://api.incident.io/****
 *         description:
 *           type: string
 *           description: Webhook description, shown in the UI
 *           example: Routes alerts to incident.io for on-call escalation
 *         body:
 *           type: string
 *           description: Optional request body template
 *           example: '{"title": "{{title}}", "status": "firing"}'
 *         updatedAt:
 *           type: string
 *           format: date-time
 *           description: Last update timestamp
 *           example: "2025-06-15T10:30:00.000Z"
 *         createdAt:
 *           type: string
 *           format: date-time
 *           description: Creation timestamp
 *           example: "2025-01-01T00:00:00.000Z"
 *     GenericWebhook:
 *       type: object
 *       required:
 *         - id
 *         - name
 *         - service
 *         - updatedAt
 *         - createdAt
 *       properties:
 *         id:
 *           type: string
 *           description: Webhook ID
 *           example: 507f1f77bcf86cd799439013
 *         name:
 *           type: string
 *           description: Webhook name
 *           example: PagerDuty Integration
 *         service:
 *           type: string
 *           enum: [generic]
 *           description: Webhook service type
 *           example: generic
 *         url:
 *           type: string
 *           description: Webhook destination URL. Masked, because the address is a secret. Only its origin is shown, followed by `/****`.
 *           example: https://example.com/****
 *         description:
 *           type: string
 *           description: Webhook description, shown in the UI
 *           example: Forwards alert payloads to an external monitoring service
 *         body:
 *           type: string
 *           description: Optional request body template
 *           example: '{"alert": "{{title}}", "severity": "{{level}}"}'
 *         updatedAt:
 *           type: string
 *           format: date-time
 *           description: Last update timestamp
 *           example: "2025-06-15T10:30:00.000Z"
 *         createdAt:
 *           type: string
 *           format: date-time
 *           description: Creation timestamp
 *           example: "2025-01-01T00:00:00.000Z"
 *     Webhook:
 *       oneOf:
 *         - $ref: '#/components/schemas/SlackWebhook'
 *         - $ref: '#/components/schemas/IncidentIOWebhook'
 *         - $ref: '#/components/schemas/GenericWebhook'
 *       discriminator:
 *         propertyName: service
 *         mapping:
 *           slack: '#/components/schemas/SlackWebhook'
 *           incidentio: '#/components/schemas/IncidentIOWebhook'
 *           generic: '#/components/schemas/GenericWebhook'
 *     PaginationMeta:
 *       type: object
 *       required:
 *         - total
 *         - limit
 *         - offset
 *       properties:
 *         total:
 *           type: integer
 *           description: Total number of items matching the query, ignoring pagination.
 *           example: 142
 *         limit:
 *           type: integer
 *           description: Maximum number of items returned in this page.
 *           example: 50
 *         offset:
 *           type: integer
 *           description: Number of items skipped before this page.
 *           example: 100
 *     WebhooksListResponse:
 *       type: object
 *       required:
 *         - data
 *         - meta
 *       properties:
 *         data:
 *           type: array
 *           description: List of webhook objects.
 *           items:
 *             $ref: '#/components/schemas/Webhook'
 *         meta:
 *           $ref: '#/components/schemas/PaginationMeta'
 *           description: Pagination metadata for this result page.
 */

const router = express.Router();

/**
 * @openapi
 * /api/v2/webhooks:
 *   get:
 *     summary: List Webhooks
 *     description: >-
 *       Retrieves webhooks for the authenticated team (paginated). Results are
 *       capped at `limit` (default and maximum 1000). When more records exist
 *       than are returned, `meta.total` exceeds `data.length`; clients with
 *       large collections must page with `limit`/`offset` to retrieve them all.
 *       Each `url` is masked; the full address is never returned.
 *     operationId: listWebhooks
 *     tags: [Webhooks]
 *     parameters:
 *       - name: limit
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 1000
 *           default: 1000
 *         description: Maximum number of webhooks to return.
 *       - name: offset
 *         in: query
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *         description: Number of webhooks to skip before returning results.
 *     responses:
 *       '200':
 *         description: Successfully retrieved webhooks
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/WebhooksListResponse'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               message: "Unauthorized access. API key is missing or invalid."
 *       '403':
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get(
  '/',
  validateRequest({ query: paginationQuerySchema }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.status(403).json({ message: 'Forbidden' });
      }

      const { limit, offset } = getPagination(req.query);
      const all = await listWebhooks(teamId);
      const total = all.length;
      const webhooks = all.slice(offset, offset + limit);

      // Surface the full count at the HTTP layer too, so a client that reads
      // headers but not the `meta` body can still detect truncation.
      res.set('X-Total-Count', String(total));
      return res.json({
        data: webhooks.map(formatExternalWebhook).filter(s => s !== undefined),
        meta: paginationMeta({ limit, offset }, total, 'webhooks'),
      });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * @openapi
 * components:
 *   schemas:
 *     WebhookInput:
 *       type: object
 *       required:
 *         - name
 *         - service
 *         - url
 *       description: |
 *         Webhook create/update body. `body`, `headers`, and `queryParams`
 *         only take effect for services that issue a templated HTTP request
 *         (`generic`, `incidentio`). The `slack` service posts a fixed payload
 *         to its incoming-webhook URL and ignores them, so supplying any of
 *         these fields on a `slack` webhook is rejected. `headers` and
 *         `queryParams` are write-only — they are accepted here but never
 *         returned by any read endpoint, so secrets such as auth tokens do
 *         not leak. On
 *         update (PUT), omitted readable fields (`description`, `body`) are
 *         cleared, while omitted `headers`/`queryParams` are preserved —
 *         send an explicit `{}` to clear them. Exception: if the destination
 *         (`url` or `service`) changes, omitted `headers`/`queryParams` are
 *         cleared rather than preserved, so stored secrets are never forwarded
 *         to a new destination; re-supply them for the new destination.
 *
 *         Read endpoints return `url` masked, as `<origin>/****`. On update,
 *         sending that value back unchanged keeps the stored address, and so
 *         does not count as a change of destination. A masked `url` that does
 *         not match the webhook, or one sent on create, is rejected with a
 *         400. In the same way, a `headers` or `queryParams` value of `****`
 *         keeps the stored value of that name, and is rejected if there is
 *         none or if the destination changes.
 *       properties:
 *         name:
 *           type: string
 *           maxLength: 1024
 *           description: Webhook name. Must be unique per service within the team.
 *           example: Production Alerts
 *         service:
 *           type: string
 *           enum: [slack, incidentio, generic]
 *           description: Webhook service type.
 *           example: slack
 *         url:
 *           type: string
 *           format: uri
 *           maxLength: 2048
 *           description: Webhook destination URL. Send the full URL to set it, or on update the masked URL from a read to keep it.
 *           example: https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX
 *         description:
 *           type: string
 *           maxLength: 2048
 *           description: Webhook description, shown in the UI.
 *           example: "Sends critical alerts to the #incidents channel"
 *         body:
 *           type: string
 *           maxLength: 16384
 *           description: Optional request body template. Only for generic/incidentio; rejected for slack.
 *           example: '{"alert": "{{title}}", "severity": "{{level}}"}'
 *         headers:
 *           type: object
 *           maxProperties: 100
 *           description: Write-only. Custom HTTP headers sent with the webhook request. Never returned on read. Only for generic/incidentio; rejected for slack. Each value is capped at 4096 characters.
 *           additionalProperties:
 *             type: string
 *             maxLength: 4096
 *           example:
 *             Authorization: Bearer secret-token
 *         queryParams:
 *           type: object
 *           maxProperties: 100
 *           description: Write-only. Query parameters appended to the webhook URL. Never returned on read. Only for generic/incidentio; rejected for slack. Each value is capped at 4096 characters.
 *           additionalProperties:
 *             type: string
 *             maxLength: 4096
 *     WebhookResponseEnvelope:
 *       type: object
 *       properties:
 *         data:
 *           $ref: '#/components/schemas/Webhook'
 *           description: The webhook object.
 */

/**
 * @openapi
 * /api/v2/webhooks:
 *   post:
 *     summary: Create Webhook
 *     description: Creates a new webhook for the authenticated team.
 *     operationId: createWebhook
 *     tags: [Webhooks]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WebhookInput'
 *     responses:
 *       '200':
 *         description: Successfully created webhook
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/WebhookResponseEnvelope'
 *       '400':
 *         description: Bad request, duplicate webhook, or a masked value that does not match a stored one
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '403':
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '503':
 *         description: The server's encryption key is missing or cannot be used, so the webhook was not saved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post(
  '/',
  validateRequest({ body: externalWebhookCreateSchema }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.status(403).json({ message: 'Forbidden' });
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

      const data = formatExternalWebhook(webhook);
      if (data === undefined) {
        return respondPersistedButUnserializable(res, webhook);
      }

      res.json({ data });
    } catch (e) {
      const refused = webhookErrorReply(e);
      if (refused) return res.status(refused.status).json(refused.body);
      if (e instanceof DuplicateNameError) {
        return res.status(400).json({ message: DUPLICATE_WEBHOOK_MESSAGE });
      }
      next(e);
    }
  },
);

/**
 * @openapi
 * /api/v2/webhooks/{id}:
 *   put:
 *     summary: Update Webhook
 *     description: |
 *       Replaces an existing webhook. Readable optional fields
 *       (`description`, `body`) are a full replace: omitting them clears
 *       them. The write-only fields `headers` and `queryParams` are never
 *       returned on read, so omitting them preserves the stored values;
 *       send an explicit empty object (`{}`) to clear them. Exception: if the
 *       destination (`url` or `service`) changes, omitted `headers`/
 *       `queryParams` are cleared rather than preserved so stored secrets are
 *       never forwarded to a new destination. Send the masked `url` from a
 *       read back unchanged to keep the stored address.
 *     operationId: updateWebhook
 *     tags: [Webhooks]
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: Webhook ID
 *         example: "507f1f77bcf86cd799439011"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WebhookInput'
 *     responses:
 *       '200':
 *         description: Successfully updated webhook
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/WebhookResponseEnvelope'
 *       '400':
 *         description: Bad request, duplicate webhook, or a masked value that does not match a stored one
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '403':
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Webhook not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '409':
 *         description: Webhook was modified concurrently; retry with current state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '503':
 *         description: The server's encryption key is missing or cannot be used, so the webhook was not saved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put(
  '/:id',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    body: externalWebhookCreateSchema,
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.status(403).json({ message: 'Forbidden' });
      }

      const { name, service, url, description, queryParams, headers, body } =
        req.body;

      const result = await updateWebhook(teamId, req.params.id, {
        name,
        service,
        url,
        description,
        queryParams,
        headers,
        body,
      });

      if (result.status === 'not_found') {
        return res.status(404).json({ message: 'Webhook not found' });
      }
      if (result.status === 'conflict') {
        return res.status(409).json({
          message:
            'Webhook was modified concurrently; please retry with the current state',
        });
      }

      const data = formatExternalWebhook(result.webhook);
      if (data === undefined) {
        return respondPersistedButUnserializable(res, result.webhook);
      }

      res.json({ data });
    } catch (e) {
      const refused = webhookErrorReply(e);
      if (refused) return res.status(refused.status).json(refused.body);
      if (e instanceof DuplicateNameError) {
        return res.status(400).json({ message: DUPLICATE_WEBHOOK_MESSAGE });
      }
      next(e);
    }
  },
);

/**
 * @openapi
 * /api/v2/webhooks/{id}:
 *   delete:
 *     summary: Delete Webhook
 *     description: >-
 *       Deletes a webhook. Blocked with a 409 while any alert still references
 *       it — reassign or remove those alerts first — so deletion never leaves an
 *       alert pointing at a missing webhook (which would silently drop
 *       notifications). Mirrors the internal webhook delete guard.
 *     operationId: deleteWebhook
 *     tags: [Webhooks]
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: Webhook ID
 *         example: "507f1f77bcf86cd799439011"
 *     responses:
 *       '200':
 *         description: Successfully deleted webhook
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmptyResponse'
 *             example: {}
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '403':
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Webhook not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '409':
 *         description: Webhook is still referenced by one or more alerts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.delete(
  '/:id',
  validateRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        return res.status(403).json({ message: 'Forbidden' });
      }

      const result = await deleteWebhook(teamId, req.params.id);

      if (result.status === 'referenced') {
        return res.status(409).json({
          message: `Cannot delete webhook: ${result.alertCount} alert(s) still reference it. Reassign or remove those alerts first.`,
        });
      }
      if (result.status === 'not_found') {
        return res.status(404).json({ message: 'Webhook not found' });
      }

      res.json({});
    } catch (e) {
      next(e);
    }
  },
);

export default router;
