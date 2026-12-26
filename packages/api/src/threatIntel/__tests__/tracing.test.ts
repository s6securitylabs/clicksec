import { execFile } from 'node:child_process';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  type Attributes,
  context,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'; // eslint-disable-line -- existing SDK
import {
  isTracingSuppressed,
  RPCType,
  setRPCMetadata,
} from '@opentelemetry/core'; // eslint-disable-line -- existing SDK
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base'; // eslint-disable-line -- existing SDK
import type express from 'express';

import {
  scrubIncomingThreatIntelTrace,
  scrubThreatIntelTrace,
  withoutThreatIntelTracing,
} from '@/threatIntel/tracing';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
const tracer = provider.getTracer('threat-intel-test');
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(provider);
});
beforeEach(() => exporter.reset());
afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
  contextManager.disable();
});

it.each([
  ['/api', '/api/api/v2/threat-intel/edl/ip.txt'],
  ['/api', '/api/API/v2/THREAT-INTEL/edl/ip.txt'],
  ['/gateway', '/gateway/api/v2/threat-intel/edl/ip.txt'],
  ['', '/api/v2/threat-intel/edl/ip.txt'],
  ['/api', '/api/v2/threat-intel/edl/ip.txt'],
])('scrubs raw incoming spans with prefix %s and path %s', (prefix, path) => {
  const req = new IncomingMessage(new Socket());
  req.url = `${path}?token[]=synthetic-raw-value`;
  req.headers = {
    host: 'inline.test',
    authorization: 'Bearer synthetic-raw-header',
  };
  const original = req.url;
  const span = tracer.startSpan('outer-http');
  context.with(trace.setSpan(ROOT_CONTEXT, span), () =>
    scrubIncomingThreatIntelTrace(req, prefix),
  );
  span.end();
  expect(exporter.getFinishedSpans()[0].attributes).toMatchObject({
    'http.url': `http://inline.test${path}?token=[REDACTED]`,
    'http.target': `${path}?token=[REDACTED]`,
    'http.request.header.authorization': ['[REDACTED]'],
  });
  expect(req.url).toBe(original);
  expect(req.headers.authorization).toBe('Bearer synthetic-raw-header');
  req.socket.destroy();
});

it('scrubs the original HTTP span and active Express span without changing authentication inputs', () => {
  const target =
    '/api/v2/threat-intel/edl/ip.txt?source=misp&token=synthetic-query-value';
  const attributes: Attributes = {
    'http.url': `https://example.test${target}`,
    'http.target': target,
    'url.full': `https://example.test${target}`,
    'url.query': target.split('?')[1],
    'http.request.header.authorization': ['Bearer synthetic-header-value'],
  };
  const serverSpan = tracer.startSpan('http-server', { attributes });
  const expressSpan = tracer.startSpan('express-middleware', { attributes });
  const req = {
    originalUrl: target,
    url: target,
    protocol: 'https',
    headers: { authorization: 'Bearer synthetic-header-value' },
    get: (name: string) =>
      name === 'host' ? 'example.test' : 'Bearer synthetic-header-value',
  };
  const next = jest.fn();
  const active = setRPCMetadata(trace.setSpan(ROOT_CONTEXT, expressSpan), {
    type: RPCType.HTTP,
    span: serverSpan,
  });
  context.with(active, () =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- only the middleware's request fields are needed
    scrubThreatIntelTrace(req as express.Request, {} as express.Response, next),
  );
  serverSpan.end();
  expressSpan.end();
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(2);
  for (const span of spans) {
    expect(span.attributes).toMatchObject({
      'http.url':
        'https://example.test/api/v2/threat-intel/edl/ip.txt?source=misp&token=[REDACTED]',
      'http.target':
        '/api/v2/threat-intel/edl/ip.txt?source=misp&token=[REDACTED]',
      'url.full':
        'https://example.test/api/v2/threat-intel/edl/ip.txt?source=misp&token=[REDACTED]',
      'url.query': 'source=misp&token=[REDACTED]',
      'http.request.header.authorization': ['[REDACTED]'],
    });
  }
  const captured = JSON.stringify(spans.map(span => span.attributes));
  expect(captured).not.toContain('synthetic-query-value');
  expect(captured).not.toContain('synthetic-header-value');
  expect(req.url).toBe(target);
  expect(req.originalUrl).toBe(target);
  expect(req.headers.authorization).toBe('Bearer synthetic-header-value');
  expect(next).toHaveBeenCalledTimes(1);
});

it('keeps core tracing suppression across the asynchronous request lifetime', async () => {
  expect(isTracingSuppressed(context.active())).toBe(false);
  await withoutThreatIntelTracing(async () => {
    expect(isTracingSuppressed(context.active())).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(isTracingSuppressed(context.active())).toBe(true);
    const span = tracer.startSpan('suppressed');
    expect(span.isRecording()).toBe(false);
    span.end();
  });
  expect(isTracingSuppressed(context.active())).toBe(false);
  expect(exporter.getFinishedSpans()).toHaveLength(0);
});

// A fresh Node process uses the production module loader. Jest's loader
// bypasses HTTP/Express require hooks and cannot prove actual instrumentation.
const httpInstrumentationProof = String.raw`
const assert = require('node:assert/strict');
const { context, ROOT_CONTEXT, trace } = require('@opentelemetry/api');
const { suppressTracing } = require('@opentelemetry/core');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
const { getHyperDXHTTPInstrumentationConfig } = require('@hyperdx/node-opentelemetry/build/src/instrumentations/http');
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const manager = new AsyncLocalStorageContextManager().enable();
context.setGlobalContextManager(manager);
trace.setGlobalTracerProvider(provider);
const advancedCapture = getHyperDXHTTPInstrumentationConfig({});
const httpInstrumentation = new HttpInstrumentation({
  ignoreIncomingRequestHook: req => req.url === '/attributes/restSearch',
  headersToSpanAttributes: {
    server: { requestHeaders: ['authorization'] },
    client: { requestHeaders: ['authorization'] },
  },
  ...advancedCapture,
  responseHook: (span, response) => {
    advancedCapture.responseHook(span, response);
    // Exercise body capture before span end as well as HyperDX's end hook.
    if (response instanceof require('node:http').IncomingMessage)
      response.on('data', chunk => span.setAttribute('http.response.body', String(chunk)));
  },
});
const expressInstrumentation = new ExpressInstrumentation();
httpInstrumentation.setTracerProvider(provider);
expressInstrumentation.setTracerProvider(provider);
const http = require('node:http');
const express = require('express');
const token = 'synthetic-edl-value';
const mispKey = 'synthetic-misp-value';
const config = require('@/config');
config.THREAT_INTEL = { ...config.THREAT_INTEL, edlToken: token, maxIndicators: 10, allowlist: [] };
config.FRONTEND_URL = 'https://frontend.example.test';
config.IS_LOCAL_APP_MODE = true;
let unavailable = false;
function stub(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
stub('@/threatIntel/storage', { queryIndicators: async () => {
  if (unavailable) throw new Error('unavailable');
  return [];
}});
const pass = (_req, _res, next) => next();
stub('@/middleware/auth', {
  validateUserAccessKey: (_req, res) => res.sendStatus(401),
  isUserAuthenticated: pass,
});
stub('@/utils/rateLimiter', { __esModule: true, default: () => (req, res, next) =>
  req.query.limited === '1' ? res.sendStatus(429) : next()
});
const router = require('@/routers/external-api/v2/threatIntel').default;
const { parseThreatIntelConfig } = require('@/threatIntel/config');
const { ingestMisp } = require('@/threatIntel/misp');
// Load the actual app so moving the scrubber behind any early middleware fails
// the proof. Keep the production body parsers, session middleware and CORS;
// replace the external Mongo store, unrelated routers and background jobs.
stub('connect-mongo', class extends require('express-session').MemoryStore {});
stub('@/middleware/supportedProfile', { supportedProfile: () => pass });
stub('@/middleware/error', {
  appErrorHandler: (error, _req, res, _next) => res.status(error.statusCode ?? 500).end(),
});
stub('@/utils/passport', { initialize: () => pass, session: () => pass });
const internal = {};
for (const name of ['root', 'agents', 'ai', 'alerts', 'detections', 'cases',
  'dashboard', 'fleetConfig', 'me', 'team', 'webhooks', 'emailChannels',
  'suppressionRules', 'pipelines', 'prometheus']) internal[name + 'Router'] = express.Router();
stub('@/routers/api', internal);
for (const name of ['coreStorage', 'clickhouseProxy', 'connections', 'favorites',
  'governance', 'iac', 'pinnedFilters', 'savedSearch', 'sources'])
  stub('@/routers/api/' + name, express.Router());
stub('@/mcp/app', express.Router());
stub('@/routers/external-api/v2', express.Router().use('/threat-intel', router));
const app = require('@/api-app').default;
let mispStatus = 200;
let mispRequests = 0;
app.use('/attributes/restSearch', (req, res) => {
  assert.equal(req.headers.authorization, mispKey);
  mispRequests++;
  res.status(mispStatus).end(mispKey);
});
const server = http.createServer(app);
let inlineServer;
function request(url, options = {}, suppressed = true) {
  const run = () => new Promise((resolve, reject) => {
    const { body, ...requestOptions } = options;
    const req = http.request(url, requestOptions, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  return suppressed ? context.with(suppressTracing(ROOT_CONTEXT), run) : run();
}
const telemetry = () => exporter.getFinishedSpans().map(span => ({
  name: span.name, scope: span.instrumentationScope.name,
  attributes: span.attributes, events: span.events, status: span.status,
}));
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  // Positive control proves advanced capture is active before checking absence.
  await request(base + '/attributes/restSearch', { headers: { Authorization: mispKey } }, false);
  await provider.forceFlush();
  const control = telemetry().filter(span => span.scope === '@opentelemetry/instrumentation-http');
  assert.equal(control.length, 1);
  assert.deepEqual(control[0].attributes['http.request.header.authorization'], [mispKey]);
  assert.equal(control[0].attributes['http.response.body'], mispKey);
  exporter.reset();
  let incomingSpans = 0;
  const statuses = [];
  for (const [method, query, expected, body] of (process.env.TRACE_PROOF_MODE === 'serverless' ? [] : [
    ['GET', '?token=' + token, 200],
    ['GET', '?token=' + token + '&max=0', 400],
    ['GET', '?token=' + token + '&limited=1', 429],
    ['HEAD', '?token=' + token, 405],
    ['GET', '?token=synthetic-invalid-value', 401],
    ['GET', '?token=' + token, 503],
    ['OPTIONS', '?token=' + token, 204],
    ['GET', '?token=' + token, 400, '{malformed'],
    ['GET', '?token[]=' + token, 400],
    ['GET', '?token%5B%5D=' + token, 400],
    ['GET', '?token[0]=' + token, 400],
    ['GET', '?token[value]=' + token, 400],
    ['GET', '?%74oken[%ZZ]=' + token, 400],
    ['GET', '?token[synthetic-key-credential]=' + token, 400],
    ['GET', '?token[]=' + token, 401],
  ])) {
    unavailable = expected === 503;
    // Each request must reach storage, including the outage case, rather than
    // a list cached by the request before it.
    require('@/threatIntel/exportCache').clearExportCache();
    const bearer = expected === 401 ? 'synthetic-invalid-value' : token;
    const status = await request(base + '/api/v2/threat-intel/edl/ip.txt' + query, {
      method, body, headers: {
        Authorization: 'Bearer ' + bearer,
        Origin: 'https://frontend.example.test',
        ...(method === 'OPTIONS' ? { 'Access-Control-Request-Method': 'GET' } : {}),
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    });
    assert.equal(status, expected);
    statuses.push(status);
    await provider.forceFlush();
    const spans = telemetry();
    const incoming = spans.filter(span => span.scope === '@opentelemetry/instrumentation-http');
    assert.equal(incoming.length, 1);
    assert.ok(incoming[0].attributes['http.target'].includes('=[REDACTED]'));
    assert.ok(incoming[0].attributes['url.query'].includes('=[REDACTED]'));
    assert.deepEqual(incoming[0].attributes['http.request.header.authorization'], ['[REDACTED]']);
    assert.ok(spans.some(span => span.scope === '@opentelemetry/instrumentation-express'));
    assert.ok(!JSON.stringify(spans).includes(token));
    assert.ok(!JSON.stringify(spans).includes('synthetic-invalid-value'));
    assert.ok(!JSON.stringify(spans).includes('synthetic-key-credential'));
    incomingSpans += incoming.length;
    exporter.reset();
  }
  // Exercise the actual outer entrypoint, including failure before Express.
  // Only DB and unrelated app infrastructure are replaced; HTTP capture is real.
  async function proveServerless() {
    let dbUnavailable = true;
    let dbAttempts = 0;
    let appCalls = 0;
    let currentRequest;
    let expectedUrl;
    let dbTraceSnapshot;
    const inlineAuthorization = 'Bearer ' + token;
    stub('@/models', { connectDB: async () => {
      dbAttempts++;
      dbTraceSnapshot = JSON.stringify(trace.getSpan(context.active()).attributes);
      // Authentication inputs must still be intact at DB initialization time.
      assert.equal(currentRequest.url, expectedUrl);
      assert.equal(currentRequest.headers.authorization, inlineAuthorization);
      if (expectedUrl.includes('/threat-intel/')) {
        const attributes = trace.getSpan(context.active()).attributes;
        assert.ok(!JSON.stringify(attributes).includes(token));
        assert.ok(!JSON.stringify(attributes).includes('synthetic-key-credential'));
      }
      if (dbUnavailable) throw new Error('synthetic offline DB failure');
    }});
    const logger = require('@/utils/logger').default;
    logger.error = () => {};
    stub('@/api-app', { __esModule: true, default: (req, res) => {
      appCalls++;
      assert.equal(req.url, expectedUrl.slice('/api'.length));
      assert.equal(req.headers.authorization, inlineAuthorization);
      return app(req, res);
    }});
    const { serverlessHandler } = require('@/serverless');
    inlineServer = http.createServer((req, res) => {
      currentRequest = req;
      serverlessHandler(req, res).catch(error => { throw error; });
    });
    await new Promise(resolve => inlineServer.listen(0, '127.0.0.1', resolve));
    const inlineBase = 'http://127.0.0.1:' + inlineServer.address().port;
    const inlineRequest = async target => {
      expectedUrl = target;
      const status = await request(inlineBase + target, { headers: { Authorization: inlineAuthorization } });
      await provider.forceFlush();
      return status;
    };
    // Positive control: unrelated DB failures still produce a credential-bearing
    // HTTP span, proving that the test did not globally disable instrumentation.
    assert.equal(await inlineRequest('/api/status?token=' + token), 503);
    assert.ok(dbTraceSnapshot.includes(token));
    let spans = telemetry();
    assert.equal(spans.filter(span => span.scope === '@opentelemetry/instrumentation-http').length, 1);
    assert.ok(JSON.stringify(spans).includes(token));
    assert.equal(appCalls, 0);
    exporter.reset();
    const inlineFailureStatuses = [];
    for (const query of [
      '?token=' + token,
      '?token[]=' + token,
      '?token%5B0%5D=' + token,
      '?%74oken[%ZZ]=' + token,
      '?token[synthetic-key-credential]=' + token,
      '',
    ]) {
      const target = '/api/api/v2/threat-intel/edl/ip.txt' + query;
      const status = await inlineRequest(target);
      inlineFailureStatuses.push(status);
      assert.equal(status, 503);
      assert.ok(!dbTraceSnapshot.includes(token));
      assert.ok(!dbTraceSnapshot.includes('synthetic-key-credential'));
      assert.equal(currentRequest.url, target);
      assert.equal(currentRequest.headers.authorization, inlineAuthorization);
      spans = telemetry();
      const incoming = spans.filter(span => span.scope === '@opentelemetry/instrumentation-http');
      assert.equal(incoming.length, 1);
      assert.deepEqual(incoming[0].attributes['http.request.header.authorization'], ['[REDACTED]']);
      assert.ok(!spans.some(span => span.scope === '@opentelemetry/instrumentation-express'));
      assert.ok(!JSON.stringify(spans).includes(token));
      assert.ok(!JSON.stringify(spans).includes('synthetic-key-credential'));
      assert.equal(appCalls, 0);
      exporter.reset();
    }
    dbUnavailable = false;
    unavailable = false;
    const inlineSuccessStatuses = [];
    for (let i = 0; i < 2; i++) {
      inlineSuccessStatuses.push(await inlineRequest('/api/api/v2/threat-intel/edl/ip.txt?token=' + token));
      spans = telemetry();
      assert.ok(!JSON.stringify(spans).includes(token));
      assert.ok(spans.some(span => span.scope === '@opentelemetry/instrumentation-express'));
      exporter.reset();
    }
    assert.deepEqual(inlineSuccessStatuses, [200, 200]);
    assert.equal(appCalls, 2);
    assert.equal(dbAttempts, 8); // Failed connections retry; successful warm calls reuse DB.
    await new Promise(resolve => inlineServer.close(resolve));
    return { inlineFailureStatuses, inlineSuccessStatuses, dbAttempts, appCalls };
  }
  const inlineSummary = process.env.TRACE_PROOF_MODE === 'serverless' ? await proveServerless() : {};
  for (const status of [200, 403, 302]) {
    mispStatus = status;
    const misp = parseThreatIntelConfig({ THREAT_INTEL_MISP_URL: base, THREAT_INTEL_MISP_API_KEY: mispKey });
    await assert.rejects(ingestMisp(misp, async () => {}), /MISP ingestion failed/);
    await provider.forceFlush();
    assert.equal(exporter.getFinishedSpans().length, 0);
  }
  assert.equal(mispRequests, 4);
  await new Promise(resolve => server.close(resolve));
  httpInstrumentation.disable();
  expressInstrumentation.disable();
  await provider.shutdown();
  manager.disable();
  process.stdout.write(JSON.stringify({ statuses, incomingSpans, mispRequests,
    ...inlineSummary }), () => process.exit(0));
})().catch(error => {
  inlineServer?.closeAllConnections();
  inlineServer?.close();
  server.closeAllConnections();
  server.close();
  process.stderr.write(String(error.stack), () => process.exit(1));
});
`;

it.each(['express', 'serverless'])(
  'protects real %s HTTP spans with advanced capture and failure controls',
  async mode => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        '-r',
        'tsconfig-paths/register',
        '-e',
        httpInstrumentationProof,
      ],
      {
        cwd: resolve(__dirname, '../../..'),
        env: {
          ...process.env,
          HYPERDX_API_KEY: '',
          OTEL_SEMCONV_STABILITY_OPT_IN: 'http/dup',
          TRACE_PROOF_MODE: mode,
        },
        timeout: 20000,
      },
    );
    expect(JSON.parse(stdout)).toEqual(
      mode === 'express'
        ? {
            statuses: [
              200, 400, 429, 405, 401, 503, 204, 400, 400, 400, 400, 400, 400,
              400, 401,
            ],
            incomingSpans: 15,
            mispRequests: 4,
          }
        : {
            statuses: [],
            incomingSpans: 0,
            mispRequests: 4,
            inlineFailureStatuses: [503, 503, 503, 503, 503, 503],
            inlineSuccessStatuses: [200, 200],
            dbAttempts: 8,
            appCalls: 2,
          },
    );
  },
);
