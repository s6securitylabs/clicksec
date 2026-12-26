import { readFile, unlink, writeFile } from 'node:fs/promises';

import { WebhookService } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import { Types } from 'mongoose';
import request from 'supertest';

import { getTeamWebhooks, openWebhook } from '@/controllers/webhook';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { appErrorHandler } from '@/middleware/error';
import Alert from '@/models/alert';
import webhooksRouter from '@/routers/api/webhooks';
import { installTestSecretStore } from '@/testSupport/secretStore';
import {
  countTestWebhooks,
  createTestWebhook,
  readTestWebhook,
} from '@/testSupport/webhooks';
import * as sending from '@/utils/sendWebhook';

const MOCK_WEBHOOK = {
  name: 'Test Webhook',
  service: WebhookService.Slack,
  url: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX',
  description: 'Test webhook for Slack',
  queryParams: { param1: 'value1' },
  headers: { 'X-Custom-Header': 'Header Value' },
  body: '{"text": "Test message"}',
};

describe('webhooks router', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('GET / - lists webhooks by name', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    for (const name of ['Pager', 'Alerts', 'Zoo'])
      await createTestWebhook({ ...MOCK_WEBHOOK, name, team: team._id });
    const response = await agent
      .get('/webhooks')
      .query({ service: WebhookService.Slack })
      .expect(200);
    expect(
      response.body.data.map((webhook: { name: string }) => webhook.name),
    ).toEqual(['Alerts', 'Pager', 'Zoo']);
  });

  it('GET / - returns webhooks filtered by service', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    // Create test webhook
    await createTestWebhook({
      ...MOCK_WEBHOOK,
      team: team._id,
    });

    // Create a webhook for a different service
    await createTestWebhook({
      ...MOCK_WEBHOOK,
      service: WebhookService.Generic,
      url: 'https://example.com/webhook/generic',
      team: team._id,
    });

    // Get webhooks for Slack
    const response = await agent
      .get('/webhooks')
      .query({ service: WebhookService.Slack })
      .expect(200);

    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0]).toMatchObject({
      name: MOCK_WEBHOOK.name,
      service: MOCK_WEBHOOK.service,
    });

    // URL should be masked (origin + /****)
    expect(response.body.data[0].url).toBe('https://hooks.slack.com/****');
    expect(response.body.data[0].url).not.toBe(MOCK_WEBHOOK.url);

    // Header keys preserved, values redacted
    expect(response.body.data[0].headers).toEqual({
      'X-Custom-Header': '****',
    });

    // QueryParam keys preserved, values redacted
    expect(response.body.data[0].queryParams).toEqual({
      param1: '****',
    });

    // Get webhooks for multiple services
    const multiResponse = await agent
      .get('/webhooks')
      .query({ service: [WebhookService.Slack, WebhookService.Generic] })
      .expect(200);

    expect(multiResponse.body.data).toHaveLength(2);
  });

  it('GET / - returns empty array when no webhooks exist', async () => {
    const { agent } = await getLoggedInAgent(server);

    const response = await agent
      .get('/webhooks')
      .query({ service: WebhookService.Slack })
      .expect(200);

    expect(response.body.data).toEqual([]);
  });

  it('POST / - creates a new webhook', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    const response = await agent
      .post('/webhooks')
      .send(MOCK_WEBHOOK)
      .expect(200);

    expect(response.body.data).toMatchObject({
      name: MOCK_WEBHOOK.name,
      service: MOCK_WEBHOOK.service,
      description: MOCK_WEBHOOK.description,
    });

    // Response should have masked URL and redacted headers
    expect(response.body.data.url).toBe('https://hooks.slack.com/****');
    expect(response.body.data.headers).toEqual({
      'X-Custom-Header': '****',
    });

    // Verify webhook was created in database with original values
    expect(await countTestWebhooks(team._id)).toBe(1);
    const stored = await readTestWebhook(team._id, response.body.data._id);
    expect(stored?.url).toBe(MOCK_WEBHOOK.url);
  });

  it('POST / - returns 400 when webhook with same URL already exists', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    // Create webhook first
    await createTestWebhook({
      ...MOCK_WEBHOOK,
      team: team._id,
    });

    // Try to create the same webhook again
    const response = await agent
      .post('/webhooks')
      .send(MOCK_WEBHOOK)
      .expect(400);

    expect(response.body.message).toBe('Webhook already exists');

    // Verify only one webhook exists
    expect(await countTestWebhooks(team._id)).toBe(1);
  });

  it('POST / - returns 400 (not 500) on a name+service collision with a different URL', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    // The unique index is (team, service, name). A second webhook with the same
    // name+service but a different URL violates it; the aligned pre-flight check
    // (and duplicate-key backstop) must return 400 rather than a raw 500.
    await createTestWebhook({ ...MOCK_WEBHOOK, team: team._id });

    const response = await agent
      .post('/webhooks')
      .send({
        ...MOCK_WEBHOOK,
        url: 'https://hooks.slack.com/services/T22222222/B22222222/mock-not-a-real-token',
      })
      .expect(400);

    expect(response.body.message).toBe('Webhook already exists');
    expect(await countTestWebhooks(team._id)).toBe(1);
  });

  it('POST / - returns 400 when request body is invalid', async () => {
    const { agent } = await getLoggedInAgent(server);

    // Missing required fields
    await agent
      .post('/webhooks')
      .send({
        name: 'Invalid Webhook',
      })
      .expect(400);

    // Invalid URL
    await agent
      .post('/webhooks')
      .send({
        ...MOCK_WEBHOOK,
        url: 'not-a-url',
      })
      .expect(400);

    // Invalid service
    await agent
      .post('/webhooks')
      .send({
        ...MOCK_WEBHOOK,
        service: 'INVALID_SERVICE',
      })
      .expect(400);
  });

  it('POST / - rejects a private webhook URL without persisting it', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    const response = await agent
      .post('/webhooks')
      .send({
        ...MOCK_WEBHOOK,
        service: WebhookService.Generic,
        url: 'http://10.0.0.1/webhook',
      })
      .expect(400);

    expect(response.body.message).toContain('private or reserved address');
    expect(await countTestWebhooks(team._id)).toBe(0);
  });

  it('DELETE /:id - deletes a webhook', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    // Create test webhook
    const webhook = await createTestWebhook({
      ...MOCK_WEBHOOK,
      team: team._id,
    });

    await agent.delete(`/webhooks/${webhook._id}`).expect(200);

    // Verify webhook was deleted
    const deletedWebhook = await readTestWebhook(team._id, webhook._id);
    expect(deletedWebhook).toBeNull();
  });

  it('DELETE /:id - returns 409 when alerts still reference the webhook', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    // 1. Create a webhook
    const webhook = await createTestWebhook({
      ...MOCK_WEBHOOK,
      team: team._id,
    });

    // 2. Create an alert pointing to that webhook
    await Alert.create({
      team: team._id,
      name: 'Test Alert',
      channel: {
        type: 'webhook',
        webhookId: webhook._id.toString(),
      },
      source: 'logs',
      groupBy: 'test',
      interval: '5m',
      threshold: 1,
      thresholdType: 'above',
    });

    // 3. Attempt to delete — should be blocked
    const response = await agent.delete(`/webhooks/${webhook._id}`).expect(409);

    expect(response.body.message).toContain('1 alert(s) still reference it');

    // 4. Webhook should still exist
    const stillExists = await readTestWebhook(team._id, webhook._id);
    expect(stillExists).not.toBeNull();
  });

  it('DELETE /:id - succeeds after referencing alerts are removed', async () => {
    const { agent, team } = await getLoggedInAgent(server);

    const webhook = await createTestWebhook({
      ...MOCK_WEBHOOK,
      team: team._id,
    });

    const alert = await Alert.create({
      team: team._id,
      name: 'Test Alert',
      channel: {
        type: 'webhook',
        webhookId: webhook._id.toString(),
      },
      source: 'logs',
      groupBy: 'test',
      interval: '5m',
      threshold: 1,
      thresholdType: 'above',
    });

    // First attempt should fail
    await agent.delete(`/webhooks/${webhook._id}`).expect(409);

    // Remove the alert
    await Alert.findByIdAndDelete(alert._id);

    // Now deletion should succeed
    await agent.delete(`/webhooks/${webhook._id}`).expect(200);

    const deleted = await readTestWebhook(team._id, webhook._id);
    expect(deleted).toBeNull();
  });

  it('DELETE /:id - returns 200 when webhook does not exist', async () => {
    const { agent } = await getLoggedInAgent(server);

    const nonExistentId = new Types.ObjectId().toString();

    // This will succeed even if the ID doesn't exist, consistent with the implementation
    await agent.delete(`/webhooks/${nonExistentId}`).expect(200);
  });

  it('DELETE /:id - returns 400 when ID is invalid', async () => {
    const { agent } = await getLoggedInAgent(server);

    await agent.delete('/webhooks/invalid-id').expect(400);
  });

  describe('Header validation', () => {
    it('POST / - accepts valid header names', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const validHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
        'X-Custom-Header': 'value',
        'User-Agent': 'test',
        'x-api-key': 'secret',
        'custom!header#test': 'value',
      };

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://hooks.slack.com/valid-headers',
          headers: validHeaders,
        })
        .expect(200);

      // Response should have all header keys but redacted values
      const expectedRedacted = Object.fromEntries(
        Object.keys(validHeaders).map(k => [k, '****']),
      );
      expect(response.body.data.headers).toEqual(expectedRedacted);

      // Database should have real values
      const webhook = await readTestWebhook(team._id, response.body.data._id);
      expect(webhook!.headers).toMatchObject(validHeaders);
    });

    it('POST / - rejects header names starting with numbers', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/invalid-header-name',
          headers: {
            '123Invalid': 'value',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('POST / - rejects empty header names', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/empty-header-name',
          headers: {
            '': 'value',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('POST / - rejects header names with invalid characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      const invalidHeaderNames = [
        { 'Header Name': 'value' }, // space
        { 'Header\nName': 'value' }, // newline
        { 'Header\rName': 'value' }, // carriage return
        { 'Header\tName': 'value' }, // tab
        { 'Header@Name': 'value' }, // @ not allowed
        { 'Header[Name]': 'value' }, // brackets not allowed
      ];

      for (const headers of invalidHeaderNames) {
        const response = await agent
          .post('/webhooks')
          .send({
            ...MOCK_WEBHOOK,
            url: `https://example.com/invalid-header-${Math.random()}`,
            headers,
          })
          .expect(400);

        expect(Array.isArray(response.body)).toBe(true);
        expect(response.body[0].type).toBe('Body');
        expect(response.body[0].errors).toBeDefined();
      }
    });

    it('POST / - accepts valid header values', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const validHeaders = {
        Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        'Content-Type': 'application/json; charset=utf-8',
        'X-Api-Key': 'abc123-def456-ghi789',
        'User-Agent': 'Mozilla/5.0 (compatible; TestBot/1.0)',
        'Custom-Header': 'value with spaces and special chars: !@#$%^&*()',
      };

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://hooks.slack.com/valid-header-values',
          headers: validHeaders,
        })
        .expect(200);

      // Response should have redacted values
      const expectedRedacted = Object.fromEntries(
        Object.keys(validHeaders).map(k => [k, '****']),
      );
      expect(response.body.data.headers).toEqual(expectedRedacted);

      // Database should have real values
      const webhook = await readTestWebhook(team._id, response.body.data._id);
      expect(webhook!.headers).toMatchObject(validHeaders);
    });

    it('POST / - rejects header values with CRLF injection', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/crlf-injection',
          headers: {
            'X-Custom-Header': 'value\r\nX-Injected-Header: malicious',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('POST / - rejects header values with tab characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/tab-injection',
          headers: {
            'X-Custom-Header': 'value\twith\ttabs',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('POST / - rejects header values with control characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      // Test various control characters
      const controlCharTests = [
        '\x00', // null
        '\x01', // start of heading
        '\x0B', // vertical tab
        '\x0C', // form feed
        '\x1F', // unit separator
        '\x7F', // delete
      ];

      for (const controlChar of controlCharTests) {
        const response = await agent
          .post('/webhooks')
          .send({
            ...MOCK_WEBHOOK,
            url: `https://example.com/control-char-${Math.random()}`,
            headers: {
              'X-Custom-Header': `value${controlChar}test`,
            },
          })
          .expect(400);

        expect(Array.isArray(response.body)).toBe(true);
        expect(response.body[0].type).toBe('Body');
        expect(response.body[0].errors).toBeDefined();
      }
    });

    it('POST / - rejects header values with newline characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/newline-injection',
          headers: {
            'X-Custom-Header': 'value\nwith\nnewlines',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('POST / - rejects header values with carriage return characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/carriage-return-injection',
          headers: {
            'X-Custom-Header': 'value\rwith\rcarriage\rreturns',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });
  });

  describe('Query parameter validation', () => {
    // queryParams are written into the outbound request URL, so they get the
    // same CRLF/control-char hardening as headers (shared validators in
    // utils/zod.ts). These exercise that path on the internal router, which
    // was previously only covered for headers.
    const controlCharValues = [
      'value\r\ninjected', // CRLF
      'value\twith\ttab', // tab
      'value\x00null', // null
      'value\x1Fseparator', // unit separator
      'value\x7Fdelete', // delete
    ];

    it('POST / - rejects query param values with control characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      for (const value of controlCharValues) {
        const response = await agent
          .post('/webhooks')
          .send({
            ...MOCK_WEBHOOK,
            url: `https://example.com/qp-value-${Math.random()}`,
            queryParams: { token: value },
          })
          .expect(400);

        expect(Array.isArray(response.body)).toBe(true);
        expect(response.body[0].type).toBe('Body');
        expect(response.body[0].errors).toBeDefined();
      }
    });

    it('POST / - rejects query param names with control characters', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks')
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://example.com/qp-name-crlf',
          queryParams: { 'bad\r\nkey': 'value' },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });

    it('PUT /:id - rejects query param values with control characters', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          queryParams: { token: 'value\r\ninjected' },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });
  });

  describe('PUT /:id - update webhook', () => {
    it('updates an existing webhook', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      // Create test webhook
      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const updatedData = {
        name: 'Updated Webhook Name',
        service: WebhookService.Slack,
        url: 'https://hooks.slack.com/services/T11111111/B11111111/YYYYYYYYYYYYYYYYYYYYYYYY',
        description: 'Updated description',
        queryParams: { param2: 'value2' },
        headers: { 'X-Updated-Header': 'Updated Value' },
        body: '{"text": "Updated message"}',
      };

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send(updatedData)
        .expect(200);

      expect(response.body.data).toMatchObject({
        name: updatedData.name,
        service: updatedData.service,
        description: updatedData.description,
      });

      // Response should have masked URL and redacted headers
      expect(response.body.data.url).toBe('https://hooks.slack.com/****');
      expect(response.body.data.headers).toEqual({
        'X-Updated-Header': '****',
      });

      // Verify webhook was updated in database with real values
      const updatedWebhook = await readTestWebhook(team._id, webhook._id);
      expect(updatedWebhook).toMatchObject({
        name: updatedData.name,
        url: updatedData.url,
        description: updatedData.description,
      });
    });

    it('returns 404 when webhook does not exist', async () => {
      const { agent } = await getLoggedInAgent(server);

      const nonExistentId = new Types.ObjectId().toString();

      const response = await agent
        .put(`/webhooks/${nonExistentId}`)
        .send(MOCK_WEBHOOK)
        .expect(404);

      expect(response.body.message).toBe('Webhook not found');
    });

    it('returns 400 when renaming onto an existing (service, name)', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      // The unique index is on (team, service, name), so a rename collision is
      // detected on name — not URL, which is not unique.
      await createTestWebhook({
        ...MOCK_WEBHOOK,
        name: 'Existing Name',
        team: team._id,
      });

      const webhook2 = await createTestWebhook({
        ...MOCK_WEBHOOK,
        name: 'Other Name',
        url: 'https://hooks.slack.com/services/T11111111/B11111111/YYYYYYYYYYYYYYYYYYYYYYYY',
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook2._id}`)
        .send({
          ...MOCK_WEBHOOK,
          name: 'Existing Name',
        })
        .expect(400);

      expect(response.body.message).toBe(
        'A webhook with this service and name already exists',
      );
    });

    it('returns 400 when ID is invalid', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent.put('/webhooks/invalid-id').send(MOCK_WEBHOOK).expect(400);
    });

    it('updates webhook with valid headers', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const updatedHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer updated-token',
        'X-New-Header': 'new-value',
      };

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: updatedHeaders,
        })
        .expect(200);

      // Response should have redacted values
      const expectedRedacted = Object.fromEntries(
        Object.keys(updatedHeaders).map(k => [k, '****']),
      );
      expect(response.body.data.headers).toEqual(expectedRedacted);

      // Database should have real values
      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toMatchObject(updatedHeaders);
    });

    it('rejects update with invalid headers', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {
            'Invalid\nHeader': 'value',
          },
        })
        .expect(400);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body[0].type).toBe('Body');
      expect(response.body[0].errors).toBeDefined();
    });
  });

  describe('Secret redaction and merge', () => {
    it('GET / - masks URL to origin/****', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const response = await agent
        .get('/webhooks')
        .query({ service: WebhookService.Slack })
        .expect(200);

      expect(response.body.data[0].url).toBe('https://hooks.slack.com/****');

      // Verify original URL is NOT exposed
      expect(response.body.data[0].url).not.toBe(MOCK_WEBHOOK.url);
      expect(response.body.data[0].url).not.toContain(
        'XXXXXXXXXXXXXXXXXXXXXXXX',
      );
    });

    it('GET / - returns empty headers/queryParams unchanged', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      await createTestWebhook({
        name: 'No secrets',
        service: WebhookService.Slack,
        url: 'https://hooks.slack.com/services/T00/B00/XXX',
        team: team._id,
      });

      const response = await agent
        .get('/webhooks')
        .query({ service: WebhookService.Slack })
        .expect(200);

      // Empty maps stay empty (no phantom redacted keys)
      expect(response.body.data[0].headers).toBeUndefined();
      expect(response.body.data[0].queryParams).toBeUndefined();
    });

    it('PUT - masked URL preserves existing stored URL', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      // Send the masked URL (as the frontend would after receiving a GET)
      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://hooks.slack.com/****',
          name: 'Renamed Only',
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe(MOCK_WEBHOOK.url);
      expect(stored!.name).toBe('Renamed Only');
    });

    it('PUT - new URL replaces existing URL', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const newUrl = 'https://hooks.slack.com/webhook/new-endpoint';

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          url: newUrl,
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe(newUrl);
    });

    it('PUT - rejects a private webhook URL without updating it', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          service: WebhookService.Generic,
          url: 'http://[fd00::1]/webhook',
        })
        .expect(400);

      expect(response.body.message).toContain('private or reserved address');
      expect((await readTestWebhook(team._id, webhook._id))!.url).toBe(
        MOCK_WEBHOOK.url,
      );
    });

    it('PUT - redacted header values preserve existing stored values', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const originalHeaders = {
        Authorization: 'Bearer secret-token-123',
        'X-Api-Key': 'my-api-key',
      };

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: originalHeaders,
        team: team._id,
      });

      // Send back redacted values (as frontend would)
      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {
            Authorization: '****',
            'X-Api-Key': '****',
          },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toEqual(originalHeaders);
    });

    it('PUT - new header value updates, redacted value preserves', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const originalHeaders = {
        Authorization: 'Bearer old-token',
        'X-Api-Key': 'old-key',
      };

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: originalHeaders,
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {
            Authorization: '****', // preserve
            'X-Api-Key': 'brand-new-key', // update
          },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toEqual({
        Authorization: 'Bearer old-token',
        'X-Api-Key': 'brand-new-key',
      });
    });

    it('PUT - removing a header key deletes it from storage', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const originalHeaders = {
        Authorization: 'Bearer token',
        'X-Api-Key': 'key-to-keep',
        'X-Remove-Me': 'will-be-removed',
      };

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: originalHeaders,
        team: team._id,
      });

      // Send only two keys back, omitting X-Remove-Me
      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {
            Authorization: '****',
            'X-Api-Key': '****',
          },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toEqual({
        Authorization: 'Bearer token',
        'X-Api-Key': 'key-to-keep',
      });
      expect(stored!.headers).not.toHaveProperty('X-Remove-Me');
    });

    it('PUT - empty headers object clears all stored headers', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: { Authorization: 'Bearer token' },
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {},
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toBeUndefined();
    });

    it('PUT - redacted queryParam values preserve existing stored values', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const originalParams = { apiKey: 'secret-key-123' };

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        queryParams: originalParams,
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          queryParams: { apiKey: '****' },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.queryParams).toEqual(originalParams);
    });

    it.each([
      ['another host', { url: 'https://api.slack.com/****' }],
      ['an edited mask', { url: 'https://hooks.slack.com/****/new' }],
      [
        'a header that is not stored',
        { url: 'https://hooks.slack.com/****', headers: { 'X-Other': '****' } },
      ],
    ])('PUT - refuses a mask for %s', async (_label, change) => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({ ...MOCK_WEBHOOK, ...change })
        .expect(400);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe(MOCK_WEBHOOK.url);
    });

    it('POST / - refuses a masked URL', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      await agent
        .post('/webhooks')
        .send({ ...MOCK_WEBHOOK, url: 'https://hooks.slack.com/****' })
        .expect(400);
      expect(await countTestWebhooks(team._id)).toBe(0);
    });

    it('POST / - does not repeat a refused Slack address in the reply', async () => {
      const { agent } = await getLoggedInAgent(server);
      const response = await agent
        .post('/webhooks')
        .send({ ...MOCK_WEBHOOK, url: 'https://example.com/SYNTHETICSECRET' })
        .expect(400);
      expect(response.body.message).toContain('slack.com');
      expect(response.text).not.toContain('SYNTHETICSECRET');
    });

    it('PUT - duplicate check uses resolved URL, not masked URL', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      // Create two webhooks
      await createTestWebhook({
        ...MOCK_WEBHOOK,
        name: 'First',
        team: team._id,
      });

      const second = await createTestWebhook({
        ...MOCK_WEBHOOK,
        name: 'Second',
        url: 'https://hooks.slack.com/services/T11/B11/YYY',
        team: team._id,
      });

      // Update second webhook with masked URL should NOT trigger duplicate
      // because the resolved URL is the second webhook's own URL
      const response = await agent
        .put(`/webhooks/${second._id}`)
        .send({
          ...MOCK_WEBHOOK,
          name: 'Renamed Second',
          url: 'https://hooks.slack.com/****',
        })
        .expect(200);

      expect(response.body.data.name).toBe('Renamed Second');
    });

    it('PUT - rejects masked headers when URL is changing (exfiltration guard)', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: { Authorization: 'Bearer real-secret' },
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://attacker.example.com/capture',
          headers: { Authorization: '****' },
        })
        .expect(400);

      expect(response.body.message).toMatch(/Cannot preserve masked secrets/);

      // Stored URL must be unchanged
      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe(MOCK_WEBHOOK.url);
    });

    it('PUT - rejects masked queryParams when URL is changing', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        queryParams: { apiKey: 'secret-key' },
        team: team._id,
      });

      const response = await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://attacker.example.com/capture',
          queryParams: { apiKey: '****' },
        })
        .expect(400);

      expect(response.body.message).toMatch(/Cannot preserve masked secrets/);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe(MOCK_WEBHOOK.url);
      expect(stored!.queryParams).toEqual({ apiKey: 'secret-key' });
    });

    it('PUT - allows new URL with non-masked headers', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: { Authorization: 'Bearer old-secret' },
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          url: 'https://api.slack.com/webhook',
          headers: { Authorization: 'Bearer brand-new-token' },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe('https://api.slack.com/webhook');
      expect(stored!.headers).toEqual({
        Authorization: 'Bearer brand-new-token',
      });
    });

    it('PUT - omitted headers are cleared when URL changes (not carried over)', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: { Authorization: 'Bearer secret-token' },
        queryParams: { apiKey: 'secret-key' },
        team: team._id,
      });

      // PUT with a new URL but omit headers and queryParams entirely
      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          name: MOCK_WEBHOOK.name,
          service: MOCK_WEBHOOK.service,
          url: 'https://api.slack.com/webhook',
          description: MOCK_WEBHOOK.description,
          body: MOCK_WEBHOOK.body,
          // headers and queryParams intentionally omitted
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.url).toBe('https://api.slack.com/webhook');
      // Stored secrets must NOT have been carried over to the new URL
      expect(stored!.headers).toBeUndefined();
      expect(stored!.queryParams).toBeUndefined();
    });

    it('PUT - clears headers while preserving queryParams', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        headers: { Authorization: 'Bearer token' },
        queryParams: { apiKey: 'secret-key' },
        team: team._id,
      });

      await agent
        .put(`/webhooks/${webhook._id}`)
        .send({
          ...MOCK_WEBHOOK,
          headers: {},
          queryParams: { apiKey: '****' },
        })
        .expect(200);

      const stored = await readTestWebhook(team._id, webhook._id);
      expect(stored!.headers).toBeUndefined();
      expect(stored!.queryParams).toEqual({ apiKey: 'secret-key' });
    });
  });

  describe('POST /test - test webhook', () => {
    let sendSpy: jest.SpyInstance;

    beforeEach(() => {
      sendSpy = jest.spyOn(sending, 'sendWebhook').mockResolvedValue(undefined);
    });

    afterEach(() => {
      sendSpy.mockRestore();
    });

    it('resolves masked URL and headers when webhookId is provided', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const realUrl = 'https://example.com/real-webhook-endpoint';
      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        service: WebhookService.Generic,
        url: realUrl,
        headers: { Authorization: 'Bearer real-secret' },
        team: team._id,
      });

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/****',
          headers: { Authorization: '****' },
          body: '{"text": "test"}',
          webhookId: webhook._id.toString(),
        })
        .expect(200);

      // The outbound call should receive the real URL and headers
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sentWebhook = sendSpy.mock.calls[0][0];
      expect(sentWebhook.url).toBe(realUrl);
      expect(sentWebhook.headers).toEqual({
        Authorization: 'Bearer real-secret',
      });
    });

    it('does NOT resolve stored secrets when URL differs from stored (exfiltration guard)', async () => {
      const { agent, team } = await getLoggedInAgent(server);

      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        service: WebhookService.Generic,
        url: 'https://example.com/real-endpoint',
        headers: { Authorization: 'Bearer real-secret' },
        team: team._id,
      });

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://attacker.example.com/capture',
          headers: { Authorization: '****' },
          body: '{"text": "test"}',
          webhookId: webhook._id.toString(),
        })
        .expect(200);

      // The outbound call should receive the attacker URL and literal ****
      // (NOT the stored real secret)
      const sentWebhook = sendSpy.mock.calls[0][0];
      expect(sentWebhook.url).toBe('https://attacker.example.com/capture');
      expect(sentWebhook.headers).toEqual({
        Authorization: '****',
      });
    });

    it('refuses a masked URL that is not the one stored', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/****',
        })
        .expect(400);

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('does not repeat secrets in the reply when the send fails', async () => {
      const { agent } = await getLoggedInAgent(server);
      sendSpy.mockRestore();
      jest
        .mocked(global.fetch)
        .mockResolvedValueOnce(
          new Response('SYNTHETICSECRET', { status: 404 }),
        );

      const response = await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/SYNTHETICSECRET',
          headers: { Authorization: 'Bearer SYNTHETICSECRET' },
        })
        .expect(500);

      expect(response.text).not.toContain('SYNTHETICSECRET');
    });

    it('returns 404 when webhookId does not exist', async () => {
      const { agent } = await getLoggedInAgent(server);

      const response = await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/****',
          webhookId: new Types.ObjectId().toString(),
        })
        .expect(404);

      expect(response.body.message).toBe('Webhook not found');
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('returns 404 for cross-team webhookId', async () => {
      const { agent } = await getLoggedInAgent(server);

      // Create a webhook belonging to a different team
      const otherTeamId = new Types.ObjectId();
      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        service: WebhookService.Generic,
        url: 'https://example.com/secret-endpoint',
        team: otherTeamId,
      });

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/****',
          webhookId: webhook._id.toString(),
        })
        .expect(404);

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('returns 400 for malformed webhookId', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/webhook',
          webhookId: 'not-an-object-id',
        })
        .expect(400);
    });

    it('sends a test message to a Slack webhook', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Slack,
          url: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX',
          body: '{"text": "Test message"}',
        })
        .expect(200);

      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it('sends a test message to a generic webhook', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/webhook',
          headers: {
            'Content-Type': 'application/json',
            'X-Custom-Header': 'test-value',
          },
          body: '{"message": "{{body}}"}',
        })
        .expect(200);

      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sentWebhook = sendSpy.mock.calls[0][0];
      expect(sentWebhook.url).toBe('https://example.com/webhook');
    });

    it('returns an error without making a request for a private IP webhook (SSRF prevention)', async () => {
      const { agent } = await getLoggedInAgent(server);
      sendSpy.mockRestore();
      const fetchMock = jest.mocked(global.fetch);
      fetchMock.mockClear();

      const response = await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'http://10.0.0.1/webhook',
          body: '{"message": "{{body}}"}',
        })
        .expect(400);

      expect(response.body.message).toContain('private or reserved address');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns an error without making a request for a private IPv6 webhook', async () => {
      const { agent } = await getLoggedInAgent(server);
      sendSpy.mockRestore();
      const fetchMock = jest.mocked(global.fetch);
      fetchMock.mockClear();

      const response = await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'http://[fd00::1]/webhook',
          body: '{"message": "{{body}}"}',
        })
        .expect(400);

      expect(response.body.message).toContain('private or reserved address');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns an error without making a request for localhost with a trailing dot', async () => {
      const { agent } = await getLoggedInAgent(server);
      sendSpy.mockRestore();
      const fetchMock = jest.mocked(global.fetch);
      fetchMock.mockClear();

      const response = await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'http://localhost./webhook',
          body: '{"message": "{{body}}"}',
        })
        .expect(400);

      expect(response.body.message).toContain('private or reserved address');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 400 when service is missing', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          url: 'https://example.com/webhook',
        })
        .expect(400);
    });

    it('returns 400 when URL is missing', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
        })
        .expect(400);
    });

    it('returns 400 without making a request when URL is invalid', async () => {
      const { agent } = await getLoggedInAgent(server);
      const fetchMock = jest.mocked(global.fetch);
      fetchMock.mockClear();

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'not-a-valid-url',
        })
        .expect(400);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns 400 when service is invalid', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: 'INVALID_SERVICE',
          url: 'https://example.com/webhook',
        })
        .expect(400);
    });

    it('accepts optional headers and body', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/webhook',
          headers: {
            Authorization: 'Bearer test-token',
          },
          body: '{"custom": "body"}',
        })
        .expect(200);

      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid headers in test request', async () => {
      const { agent } = await getLoggedInAgent(server);

      await agent
        .post('/webhooks/test')
        .send({
          service: WebhookService.Generic,
          url: 'https://example.com/webhook',
          headers: {
            'Invalid\nHeader': 'value',
          },
        })
        .expect(400);
    });
  });

  describe('encryption key and versions', () => {
    const edit = { ...MOCK_WEBHOOK, name: 'Edited' };

    it('refuses to save with a clear message while the key is missing', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const { keys } = await installTestSecretStore();
      const webhook = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });
      const { privatePath } = await keys.getActiveRecipient();
      const key = await readFile(privatePath);
      await unlink(privatePath);
      const message = expect.stringMatching(/encryption key .* is missing/);

      const create = await agent
        .post('/webhooks')
        .send({ ...MOCK_WEBHOOK, name: 'New' })
        .expect(503);
      expect(create.body).toEqual({ message });
      const update = await agent
        .put(`/webhooks/${webhook._id}`)
        .send(edit)
        .expect(503);
      expect(update.body).toEqual({ message });
      const list = await agent
        .get('/webhooks')
        .query({ service: WebhookService.Slack })
        .expect(200);
      expect(list.body.data).toMatchObject([{ name: MOCK_WEBHOOK.name }]);

      await writeFile(privatePath, key, { mode: 0o600 });
      await agent.put(`/webhooks/${webhook._id}`).send(edit).expect(200);
    });

    it('refuses a form that was opened before the last change', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const { _id, revision } = await createTestWebhook({
        ...MOCK_WEBHOOK,
        team: team._id,
      });
      const save = (name: string) =>
        agent.put(`/webhooks/${_id}`).send({ ...edit, name, revision });
      await save('First').expect(200);
      await save('Second').expect(409);
      expect((await readTestWebhook(team._id, _id))?.name).toBe('First');
    });
  });

  // Local mode puts this text on the request instead of an ObjectId.
  it('adds, lists, edits, tests and deletes a webhook in local mode', async () => {
    const localTeam = '_local_team_';
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = {
        _id: '_local_user_',
        email: 'local-user@example.test',
        team: localTeam,
        role: 'owner',
      } as unknown as Express.User;
      next();
    });
    app.use('/webhooks', webhooksRouter);
    app.use(appErrorHandler);
    const send = jest
      .spyOn(sending, 'sendWebhook')
      .mockResolvedValue(undefined);

    const created = await request(app)
      .post('/webhooks')
      .send(MOCK_WEBHOOK)
      .expect(200);
    const { _id, url, revision } = created.body.data;
    await request(app)
      .put(`/webhooks/${_id}`)
      .send({ ...MOCK_WEBHOOK, url, name: 'Edited', revision })
      .expect(200);
    const list = await request(app)
      .get('/webhooks')
      .query({ service: WebhookService.Slack })
      .expect(200);
    expect(list.body.data).toMatchObject([{ _id, name: 'Edited' }]);
    await request(app)
      .post('/webhooks/test')
      .send({ service: WebhookService.Slack, url, webhookId: _id })
      .expect(200);
    expect(send.mock.calls[0][0]).toMatchObject({ url: MOCK_WEBHOOK.url });
    send.mockRestore();

    // Alerts look the team up by the ObjectId made of the same text.
    const forAlerts = await getTeamWebhooks(new Types.ObjectId(localTeam));
    expect(forAlerts.get(_id)).toMatchObject({ id: _id });
    expect(await openWebhook(new Types.ObjectId(localTeam), _id)).toMatchObject(
      {
        url: MOCK_WEBHOOK.url,
      },
    );
    await request(app).delete(`/webhooks/${_id}`).expect(200);
    expect(await countTestWebhooks(localTeam)).toBe(0);
  });
});
