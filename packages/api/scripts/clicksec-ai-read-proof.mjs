import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

// A loopback-only request sentinel. It deliberately returns a terminal 400;
// no real provider, generation or provider safety outcome is exercised.
const { fetch } = globalThis;
const sentinelMessage = 'ClickSec isolated metadata request sentinel';
const validateUrl = value => {
  const url = new URL(value);
  if (
    process.env.CLICKSEC_TENANT_PROOF_ISOLATED !== '1' ||
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port
  ) {
    throw new Error(
      'AI proof requires an explicit loopback disposable sentinel',
    );
  }
  return url;
};

export function createAIReadProof({ request, cookies, sourceIds }) {
  const endpoint = process.env.CLICKSEC_TENANT_PROOF_AI_SENTINEL_URL;
  if (!endpoint) return undefined;
  const url = validateUrl(endpoint);
  const captures = async () => {
    const response = await fetch(new URL('/captures', url), {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const assistant = (index, sourceId) =>
    request('/ai/assistant', {
      method: 'POST',
      cookie: index == null ? undefined : cookies.at(index),
      json: { text: 'Count my logs', sourceId: sourceId.toString() },
    });
  return {
    async blocked(index, sourceId, status, message) {
      const before = (await captures()).length;
      const response = await assistant(index, sourceId);
      assert.equal(response.status, status, response.body);
      if (message) assert.ok(response.body.includes(message), response.body);
      assert.equal(
        (await captures()).length,
        before,
        'Rejected read reached sentinel',
      );
      assert.ok(!response.body.includes('mcp-owner-1'), response.body);
      return response;
    },
    async own(index) {
      const before = (await captures()).length;
      const response = await assistant(index, sourceIds.at(index));
      assert.equal(response.status, 500, response.body);
      assert.ok(response.body.includes(sentinelMessage), response.body);
      const after = await captures();
      assert.equal(after.length, before + 1, 'Expected one sentinel request');
      const body = after.at(-1);
      assert.ok(body.includes(`mcp-owner-${index}`), body);
      assert.ok(!body.includes(`mcp-owner-${1 - index}`), body);
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const url = validateUrl(process.env.CLICKSEC_TENANT_PROOF_AI_SENTINEL_URL);
  const captures = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/captures') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(captures));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024 * 1024) throw new Error('Sentinel body limit');
      }
      assert.ok(captures.length < 100, 'Sentinel request limit');
      captures.push(body);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: sentinelMessage, type: 'invalid_request_error' },
        }),
      );
    } catch {
      res.writeHead(413).end();
    }
  });
  server.listen(Number(url.port), url.hostname);
  const stop = () => server.close();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
