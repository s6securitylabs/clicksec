/**
 * Sends webhooks that fail in every way we know of, with the real logger, the
 * real HTTP libraries and real tracing, then prints what the traces recorded.
 * Jest replaces module loading, which switches tracing off, so
 * utils/__tests__/webhookSecrecy.test.ts runs this in a process of its own and
 * reads the log from its output.
 *
 * Every secret is made up and contains SYNTHETICSECRET.
 */
import dns from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { context, trace } from '@opentelemetry/api';

// Modules load in this order on purpose: tracing must start before the HTTP
// libraries. tsconfig-paths resolves the "@" names.
const load = createRequire(__filename);
const { AsyncLocalStorageContextManager } = load(
  '@opentelemetry/context-async-hooks',
);
const { suppressTracing } = load('@opentelemetry/core');
const { HttpInstrumentation } = load('@opentelemetry/instrumentation-http');
const { UndiciInstrumentation } = load('@opentelemetry/instrumentation-undici');
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = load(
  '@opentelemetry/sdk-trace-base',
);
const { getHyperDXHTTPInstrumentationConfig } = load(
  '@hyperdx/node-opentelemetry/build/src/instrumentations/http',
);

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(provider);
// Record as much as tracing can: headers and bodies too, with no word list to
// hold any back.
const http_ = new HttpInstrumentation({
  ...getHyperDXHTTPInstrumentationConfig({
    httpCaptureBodyKeywordsFilter: 'never-matches',
  }),
  // The pretend receiver runs in this process, but its traces are not ours.
  ignoreIncomingRequestHook: (req: IncomingMessage) =>
    req.headers.host?.startsWith('hooks.slack.com') ?? false,
});
const undici = new UndiciInstrumentation();
http_.setTracerProvider(provider);
undici.setTracerProvider(provider);

const http: typeof import('node:http') = load('node:http');

// Slack addresses must end in slack.com. Nothing leaves this machine.
const HOST = 'hooks.slack.com';
const loopback = [{ address: '127.0.0.1', family: 4 }];
Object.assign(dns, {
  lookup: (_name: string, options: any, done: any) =>
    options?.all ? done(null, loopback) : done(null, '127.0.0.1', 4),
});

// Sessions are the only part of the app that connects on load.
const mongoStore = load.resolve('connect-mongo');
load.cache[mongoStore] = {
  id: mongoStore,
  filename: mongoStore,
  loaded: true,
  exports: class extends load('express-session').MemoryStore {},
} as unknown as NodeJS.Module;

// Retry as often as the app does, but without its pauses of seconds.
const retry = load('@/utils/retry');
const { withRetry } = retry;
retry.withRetry = (send: unknown, options: object) =>
  withRetry(send, { ...options, initialDelayMs: 20, jitter: false });
const slack = load('@/utils/slack');
// Alerts, the sender and the Test button all send with this function.
const { sendWebhook }: typeof import('@/utils/sendWebhook') = load(
  '@/utils/sendWebhook',
);
const app = load('@/api-app').default;

const listen = async (server: import('node:http').Server) => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
};

// Repeats what it was sent, as some receivers do in their error replies.
const receiver = http.createServer((req, res) => {
  req.resume();
  const wanted = /answer-(\d+)/.exec(req.url ?? '')?.[1];
  if (!wanted) return; // Never answers, so the sender times out.
  res.writeHead(Number(wanted), { Location: req.url });
  res.end(JSON.stringify([req.url, req.headers]));
});

function request(url: string, body?: string) {
  return new Promise<{ status?: number; text: string }>((done, reject) => {
    const req = http.request(
      url,
      {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json' },
      },
      res => {
        let text = '';
        res.on('data', chunk => (text += chunk));
        res.on('end', () => done({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const untraced: typeof request = (url, body) =>
  context.with(suppressTracing(context.active()), () => request(url, body));

const message = {
  hdxLink: 'https://clicksec.example/alerts/1',
  title: 'Synthetic alert',
  body: 'Synthetic body',
  startTime: 0,
  endTime: 60_000,
  eventId: 'synthetic-event',
  state: 'ALERT',
} as Parameters<typeof sendWebhook>[1];

async function main() {
  const port = await listen(receiver);
  const closed = http.createServer();
  const closedPort = await listen(closed);
  await new Promise(done => closed.close(done));

  const path = 'services/T0/B0/SYNTHETICSECRET-path?key=SYNTHETICSECRET-inline';
  const at = (prefix: string) => `http://${HOST}:${port}/${prefix}/${path}`;
  const cases: [string, string, Record<string, unknown>?][] = [
    ['refused-address', `http://10.0.0.1/${path}`],
    // Every name leads to this machine, and this one is not allowed to.
    ['refused-name', `http://inside.slack.com:${port}/${path}`],
    ['refused-connection', `http://${HOST}:${closedPort}/${path}`],
    ['timeout', at('silent')],
    ['404', at('answer-404')],
    ['500', at('answer-500')],
    ['302', at('answer-302')],
  ];
  const services = [
    WebhookService.Slack,
    WebhookService.Generic,
    WebhookService.IncidentIO,
  ];
  const jobs = services.flatMap(service =>
    [true, false].flatMap(once =>
      cases.map(([name, url]) => ({ service, once, name, url, extra: {} })),
    ),
  );
  const generic = { service: WebhookService.Generic, once: true };
  const jobsBeforeSending = [
    {
      ...generic,
      name: 'login-in-address',
      url: `http://user:SYNTHETICSECRET-login@${HOST}:${port}/${path}`,
      extra: {},
    },
    {
      ...generic,
      name: 'bad-header',
      url: at('answer-200'),
      extra: { headers: { 'X-Key': 'SYNTHETICSECRET-header\nline' } },
    },
    {
      ...generic,
      name: 'bad-template',
      url: at('answer-200'),
      extra: { body: '{"key":"SYNTHETICSECRET-body","text":"{{#if}"}' },
    },
  ];

  const sendAll = (some: (typeof jobs)[number][]) =>
    Promise.all(
      some.map(async ({ service, once, name, url, extra }) => {
        const id = `${service}-${name}-${once ? 'once' : 'retried'}`;
        const { headers, ...rest } = extra as {
          headers?: Record<string, string>;
        };
        const webhook = {
          _id: id,
          team: 'synthetic-team',
          service,
          url,
          headers: headers ?? { 'X-Key': 'SYNTHETICSECRET-header' },
          queryParams: { token: 'SYNTHETICSECRET-query' },
          ...rest,
        } as unknown as Parameters<typeof sendWebhook>[0];
        // A span of our own, as the alert task has, so nested spans count.
        return trace.getTracer('proof').startActiveSpan('alert', async span => {
          try {
            await sendWebhook(webhook, message, { singleAttempt: once });
            return { id, error: null };
          } catch (error) {
            span.recordException(error as Error);
            const { inspect } = load('node:util');
            return {
              id,
              error: inspect(error, { depth: 10, showHidden: true }),
            };
          } finally {
            span.end();
          }
        });
      }),
    );
  // Only the silent receiver should run out of time, also on a busy machine. So
  // it goes last, with a short limit that the others never have.
  const all = [...jobs, ...jobsBeforeSending];
  slack.WEBHOOK_REQUEST_TIMEOUT_MS = 5_000;
  const thrown = await sendAll(all.filter(job => job.name !== 'timeout'));
  slack.WEBHOOK_REQUEST_TIMEOUT_MS = 200;
  thrown.push(...(await sendAll(all.filter(job => job.name === 'timeout'))));

  // Requests to our own API that carry an address. The sending half stands for
  // someone's browser, so it is not traced. They have no
  // login, so they are refused, but only after the body has been read.
  const api = http.createServer(app);
  const base = `http://127.0.0.1:${await listen(api)}`;
  const body = JSON.stringify({ url: `https://${HOST}/${path}` });
  const replies: Record<string, unknown> = {};
  for (const route of ['/webhooks', '/api/v2/webhooks', '/mcp'])
    replies[route] = await untraced(base + route, body);
  // Not valid JSON, so body-parser puts the body in its error.
  replies.malformed = await untraced(
    `${base}/webhooks`,
    '{"url":SYNTHETICSECRET',
  );
  await new Promise(done => setTimeout(done, 200));
  const spans = exporter.getFinishedSpans();

  // Shows that tracing was on: these must record the address.
  exporter.reset();
  await request(`http://127.0.0.1:${port}/answer-200/CONTROL-http`);
  await fetch(`http://127.0.0.1:${port}/answer-200/CONTROL-fetch`);
  await request(`${base}/me`, '{"note":"CONTROL-body"}');
  await new Promise(done => setTimeout(done, 200));
  type ReadableSpan = Record<
    'name' | 'kind' | 'attributes' | 'events' | 'status',
    unknown
  >;
  const describe = (spans: ReadableSpan[]) =>
    spans.map(({ name, kind, attributes, events, status }) => ({
      name,
      kind,
      attributes,
      events,
      status,
    }));
  process.stdout.write(
    `\nPROOF ${JSON.stringify({
      thrown,
      replies,
      spans: describe(spans),
      control: describe(exporter.getFinishedSpans()),
    })}\n`,
    // Give the logger's worker thread time to write its last lines.
    () => setTimeout(() => process.exit(0), 300),
  );
}

main().catch(error => {
  process.stderr.write(String(error?.stack ?? error), () => process.exit(1));
});
