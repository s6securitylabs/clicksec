#!/usr/bin/env node
// One normal collector fixture owns storage, enrollment, telemetry and final accounting.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { port, stop } from './managed-team-proof-runtime.mjs';
import { runStandardDurability } from './standard-collector-durability-proof.mjs';
import { verifyAppArtifacts } from './release-candidate-artifacts.mjs';
import { drainCleanup, digest } from './packaged-collector-runtime.mjs';
import {
  createIntegratedProducer,
  integratedSearchDefinition,
  verifyIntegratedJourney,
} from './integrated-release-accounting.mjs';

const execute = promisify(execFile);
const env = process.env;
assert.equal(
  env.CLICKSEC_INTEGRATED_RELEASE_ISOLATED,
  '1',
  'Explicit integrated local-fixture opt-in required',
);
assert.ok(
  env.CLICKSEC_RELEASE_APP_ARTIFACTS,
  'Source-bound production app record required',
);
const appPort = await port();
const baseURL = `http://127.0.0.1:${appPort}`;
const serve = server =>
  new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => done(server.address().port));
  });
const closeServer = server => {
  if (!server.listening) return Promise.resolve();
  return new Promise((done, reject) => {
    server.close(error => (error ? reject(error) : done()));
    server.closeAllConnections();
  });
};
const result = await runStandardDurability(
  { ...env, CLICKSEC_STANDARD_FRONTEND_URL: baseURL },
  {
    journey: async context => {
      const {
        root,
        output,
        run,
        apiUrl,
        cookie,
        request,
        source,
        collector,
        accepted,
        search,
        waitFor,
        save,
        saveText,
        taskEnvironment,
      } = context;
      const appRecord = JSON.parse(
        await readFile(env.CLICKSEC_RELEASE_APP_ARTIFACTS, 'utf8'),
      );
      const manifest = JSON.parse(
        await readFile(join(root, '.clicksec-candidate-manifest.json'), 'utf8'),
      );
      await verifyAppArtifacts(root, manifest, appRecord);
      const nonce = randomBytes(32).toString('hex');
      const redact = text =>
        context
          .redact(String(text))
          .replaceAll(nonce, '<private-control-route>');
      let app, controller, receiver;
      let appOutput = '';
      const receipts = [];
      const actions = [];
      const tasks = [];
      let triggerBoundary;
      let evidence;
      const predicate = `LogAttributes['proof.run']='${run}' AND LogAttributes['proof.event_id'] LIKE 'ui-%' AND LogAttributes['proof.event_id'] != 'ui-filtered'`;
      const select =
        'Timestamp, Body, ServiceName, SeverityText, LogAttributes';
      const { prepare, deliver, produce } = createIntegratedProducer({
        events: context.events,
        create: context.prepareEvent,
        accepted,
        search,
        waitFor,
      });
      const snapshot = async id => {
        assert.match(id, /^[a-f0-9]{24}$/u);
        const [rule, findings, executions] = await Promise.all(
          ['', '/findings', '/executions'].map(suffix =>
            request(`/detections/${id}${suffix}`, undefined, 'GET'),
          ),
        );
        return {
          rule: rule.data,
          findings: findings.data,
          executions: executions.data,
          receipts: [...receipts],
        };
      };
      const evaluate = async expectedBoundary => {
        if (expectedBoundary !== undefined)
          assert.equal(
            Math.floor(Date.now() / 60_000) * 60_000,
            expectedBoundary,
            'Normal scheduler must still be in the selected minute',
          );
        const startedAt = new Date().toISOString();
        const task = await execute(
          process.execPath,
          [join(root, 'packages/api/build/tasks/index.js'), 'check-alerts'],
          {
            cwd: output,
            env: { ...taskEnvironment, FRONTEND_URL: baseURL },
            timeout: 30_000,
            maxBuffer: 4 * 1024 * 1024,
          },
        );
        const record = {
          startedAt,
          completedAt: new Date().toISOString(),
          expectedBoundary,
          command: [
            'node',
            'packages/api/build/tasks/index.js',
            'check-alerts',
          ],
          environment: {
            ...taskEnvironment,
            EXPRESS_SESSION_SECRET: '<private-fixture-secret>',
            FRONTEND_URL: baseURL,
          },
        };
        tasks.push(record);
        await saveText(
          `alert-task-${tasks.length}.log`,
          task.stdout + task.stderr,
        );
        // Task exit success is deliberately NOT an alert-success assertion.
        return record;
      };
      try {
        receiver = createServer(async (req, res) => {
          try {
            if (req.method !== 'POST' || req.url !== `/${nonce}/notification`) {
              res.writeHead(404).end();
              return;
            }
            let body = '';
            for await (const chunk of req) {
              body += chunk;
              assert.ok(
                body.length < 1024 * 1024,
                'Bounded local notification body',
              );
            }
            const key = req.headers['idempotency-key'];
            assert.equal(
              typeof key,
              'string',
              'Actual idempotency key required',
            );
            JSON.parse(body);
            receipts.push({
              key,
              body,
              receivedAt: new Date().toISOString(),
              acknowledgedStatus: 200,
            });
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end('{"accepted":true}');
          } catch (error) {
            actions.push({
              path: '/notification',
              error: redact(error.message),
            });
            if (!res.destroyed && !res.headersSent) res.writeHead(500).end();
            else res.destroy();
          }
        });
        const receiverPort = await serve(receiver);
        const webhook = await request('/webhooks', {
          name: 'Owned security receiver',
          service: 'generic',
          url: `http://127.0.0.1:${receiverPort}/${nonce}/notification`,
          body: JSON.stringify({
            state: '{{state}}',
            startTime: '{{startTime}}',
            endTime: '{{endTime}}',
            eventId: '{{eventId}}',
            title: '{{title}}',
            body: '{{body}}',
          }),
        });
        const savedSearch = await request(
          '/saved-search',
          integratedSearchDefinition({ source: source.id, select, predicate }),
        );
        const initial = await produce('ui-initial');
        const filtered = await produce('ui-filtered');
        const session = {
          baseURL,
          cookie,
          run,
          sourceId: source.id,
          sourceName: source.name,
          savedSearchId: savedSearch.id ?? savedSearch._id,
          webhookId: webhook.data._id,
          predicate,
          select,
          initial,
          filtered,
        };
        controller = createServer(async (req, res) => {
          try {
            const path = req.url?.replace(`/${nonce}`, '');
            assert.ok(
              req.url?.startsWith(`/${nonce}/`),
              'Private owned control route required',
            );
            let raw = '';
            for await (const chunk of req) {
              raw += chunk;
              assert.ok(raw.length < 8192);
            }
            const body = raw ? JSON.parse(raw) : {};
            let value;
            if (req.method === 'GET' && path === '/session') value = session;
            else if (req.method === 'POST' && path === '/prepare-event')
              value = prepare(body.id);
            else if (req.method === 'POST' && path === '/deliver-event')
              value = await deliver(body.id);
            else if (req.method === 'POST' && path === '/produce')
              value = await produce(body.id);
            else if (req.method === 'POST' && path === '/snapshot')
              value = await snapshot(body.id);
            else if (req.method === 'POST' && path === '/evaluate') {
              await evaluate(body.expectedBoundary);
              value = await snapshot(body.id);
            } else if (req.method === 'POST' && path === '/prepare-trigger') {
              // No clock override: allow enough real time for preview, enable and task startup.
              await waitFor(
                () => Date.now() % 60_000 < 10_000,
                'Fresh real scheduler minute',
                75_000,
              );
              // Ingest in the current minute, finish browser preparation, then
              // evaluate immediately after that minute actually closes.
              triggerBoundary =
                Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
              const events = [];
              for (const id of ['ui-alert-first', 'ui-alert-second'])
                events.push(
                  await produce(
                    id,
                    String(
                      BigInt(triggerBoundary - 59_000) * 1_000_000n +
                        BigInt(events.length),
                    ),
                  ),
                );
              value = {
                boundary: triggerBoundary,
                from: new Date(triggerBoundary - 60_000).toISOString(),
                to: new Date(triggerBoundary).toISOString(),
                events,
              };
            } else if (req.method === 'POST' && path === '/await-trigger') {
              assert.ok(triggerBoundary);
              await waitFor(
                () => Date.now() >= triggerBoundary + 1000,
                'Prepared trigger minute actually closes',
                75_000,
              );
              assert.equal(
                Math.floor(Date.now() / 60_000) * 60_000,
                triggerBoundary,
              );
              value = { boundary: triggerBoundary };
            } else if (req.method === 'POST' && path === '/evaluate-next') {
              assert.ok(triggerBoundary);
              await waitFor(
                () => Date.now() >= triggerBoundary + 61_000,
                'Real recovery minute closes',
                75_000,
              );
              assert.equal(
                Math.floor(Date.now() / 60_000) * 60_000,
                triggerBoundary + 60_000,
                'Recovery must be the adjacent real minute',
              );
              await evaluate(triggerBoundary + 60_000);
              value = await snapshot(body.id);
            } else throw new Error('Unsupported owned proof command');
            actions.push({
              path,
              completedAt: new Date().toISOString(),
              ...(path === '/session' ? {} : { input: body, result: value }),
            });
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify(value));
          } catch (error) {
            actions.push({
              path: req.url?.replace(nonce, '<private>'),
              error: redact(error.stack ?? error.message),
            });
            res
              .writeHead(500, { 'content-type': 'application/json' })
              .end(JSON.stringify({ error: redact(error.message) }));
          }
        });
        const controlPort = await serve(controller);
        const appEnvironment = {
          PATH: env.PATH,
          HOME: output,
          NODE_ENV: 'production',
          NODE_OPTIONS: taskEnvironment.NODE_OPTIONS,
          DOTENV_CONFIG_PATH: '/dev/null',
          NEXT_TELEMETRY_DISABLED: '1',
          HDX_PREVIEW_INLINE_API: 'false',
          NEXT_PUBLIC_IS_LOCAL_MODE: 'false',
          NEXT_PUBLIC_THEME: 'clicksec',
          NEXT_PUBLIC_IS_OSS: 'true',
          HYPERDX_API_PORT: new URL(apiUrl).port,
          SERVER_URL: apiUrl,
          NEXT_PUBLIC_SERVER_URL: apiUrl,
        };
        app = spawn(
          process.execPath,
          [
            join(root, 'node_modules/next/dist/bin/next'),
            'start',
            '--hostname',
            '127.0.0.1',
            '--port',
            String(appPort),
          ],
          {
            cwd: join(root, 'packages/app'),
            env: appEnvironment,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let appFailure;
        app.on('error', error => {
          appFailure = error;
          appFailure.terminalProofFailure = true;
          appOutput += redact(error.message);
        });
        app.stdout.on('data', data => {
          appOutput += redact(data);
        });
        app.stderr.on('data', data => {
          appOutput += redact(data);
        });
        await waitFor(async () => {
          if (appFailure) throw appFailure;
          if (app.exitCode !== null || app.signalCode !== null) {
            const error = new Error('Production app exited');
            error.terminalProofFailure = true;
            throw error;
          }
          return (
            await fetch(`${baseURL}/api/health`, {
              signal: AbortSignal.timeout(3000),
            })
          ).ok;
        }, 'Production app proxy reaches this candidate API');
        const runtimeScript = await readFile(
          join(root, 'packages/app/public/__ENV.js'),
        );
        const servedScript = Buffer.from(
          await (
            await fetch(`${baseURL}/__ENV.js`, {
              signal: AbortSignal.timeout(3000),
            })
          ).arrayBuffer(),
        );
        assert.equal(
          digest(servedScript),
          digest(runtimeScript),
          'Browser runtime script must match this app configuration',
        );
        await saveText('app-runtime-env.js', runtimeScript.toString());
        await save('integrated-runtime.json', {
          runtimeScriptSha256: digest(runtimeScript),
          collector,
          apiUrl,
          appPid: app.pid,
          appPort,
          appCommand: ['next', 'start', '--hostname', '127.0.0.1'],
          appEnvironment,
          appArtifactRecord: appRecord,
          sourceId: source.id,
          webhookId: webhook.data._id,
          savedSearchId: session.savedSearchId,
          predicate,
          select,
        });
        const browser = await execute(
          process.execPath,
          [
            join(root, 'node_modules/@playwright/test/cli.js'),
            'test',
            '--config',
            join(root, 'packages/app/playwright.release.config.ts'),
          ],
          {
            cwd: root,
            env: {
              PATH: env.PATH,
              HOME: env.HOME,
              NODE_OPTIONS: taskEnvironment.NODE_OPTIONS,
              DOTENV_CONFIG_PATH: '/dev/null',
              CLICKSEC_RELEASE_CONTROL_URL: `http://127.0.0.1:${controlPort}/${nonce}`,
              CLICKSEC_RELEASE_BROWSER_OUTPUT: join(output, 'browser'),
            },
            timeout: 400_000,
            maxBuffer: 4 * 1024 * 1024,
          },
        ).catch(async error => {
          await saveText(
            'browser-run.log',
            redact((error.stdout ?? '') + (error.stderr ?? '')),
          );
          throw error;
        });
        await saveText(
          'browser-run.log',
          redact(browser.stdout + browser.stderr),
        );
        evidence = JSON.parse(
          await readFile(
            join(output, 'browser', 'integrated-journey.json'),
            'utf8',
          ),
        );
        assert.equal(evidence.status, 'passed');
        assert.equal(
          receipts.length,
          2,
          'Only actual trigger and recovery requests may reach the local receiver',
        );
        assert.deepEqual(
          receipts.map(receipt => JSON.parse(receipt.body).state),
          ['ALERT', 'OK'],
        );
        assert.equal(new Set(receipts.map(receipt => receipt.key)).size, 2);
        return {
          status: 'passed',
          collectorId: collector.id,
          sourceId: source.id,
          savedSearchId: session.savedSearchId,
          dashboardId: evidence.dashboardId,
          detectionId: evidence.detectionId,
          browser: evidence,
          receiptCount: receipts.length,
          appSourceIdentity: appRecord.sourceIdentity,
        };
      } finally {
        await drainCleanup([
          async () => {
            if (app?.pid) await stop(app);
          },
          async () => {
            if (controller) await closeServer(controller);
          },
          async () => {
            if (receiver) await closeServer(receiver);
          },
          () => saveText('production-app.log', appOutput),
          () => save('integrated-control-actions.json', actions),
          () => save('integrated-alert-tasks.json', tasks),
          () => save('integrated-local-receipts.json', receipts),
        ]);
      }
    },
  },
);
const jsonEvidence = async name =>
  JSON.parse(await readFile(join(result.output, name), 'utf8'));
const accounting = verifyIntegratedJourney({
  journey: result.journey,
  attempts: await jsonEvidence('producer-transcript.json'),
  rows: (await jsonEvidence('settled-search.json')).data,
  receipts: await jsonEvidence('integrated-local-receipts.json'),
});
const integratedResult = { ...result, integratedAccounting: accounting };
await writeFile(
  join(result.output, 'integrated-result.json'),
  JSON.stringify(integratedResult, null, 2) + '\n',
  { mode: 0o600, flag: 'wx' },
);
process.stdout.write(
  JSON.stringify({
    status: integratedResult.status,
    output: result.output,
    integratedAccounting: accounting,
  }) + '\n',
);
