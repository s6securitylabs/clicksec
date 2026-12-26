import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appSourceIdentity,
  artifactHashes,
  verifyAppArtifacts,
} from '../../clicksec/release-candidate-artifacts.mjs';
import {
  createIntegratedProducer,
  integratedSearchDefinition,
  verifyIntegratedJourney,
} from '../../clicksec/integrated-release-accounting.mjs';

test('integrated saved-search request includes the required API tags array', () => {
  assert.deepEqual(
    integratedSearchDefinition({
      source: 'owned-source',
      select: 'Timestamp, Body',
      predicate: "LogAttributes['proof.run']='owned-run'",
    }),
    {
      name: 'Owned aliased security search',
      source: 'owned-source',
      select: 'Timestamp, Body',
      where: "LogAttributes['proof.run']='owned-run'",
      whereLanguage: 'sql',
      tags: [],
      filters: [],
    },
  );
});

test('held event preparation sends nothing and delivery preserves original producer bytes and nanoseconds', async () => {
  const { producerEvent } = await import(
    '../../clicksec/standard-collector-accounting.mjs'
  );
  const events = new Map();
  const attempts = [];
  let queryCount = 0;
  const producer = createIntegratedProducer({
    events,
    create: (id, timestamp) => {
      const value = producerEvent('standard-abcdef', id, timestamp);
      events.set(id, value);
      return value;
    },
    accepted: async id => {
      const attempt = {
        ...events.get(id),
        outcome: 'accepted',
        attemptedAt: new Date().toISOString(),
      };
      attempts.push(structuredClone(attempt));
      return attempt;
    },
    search: async () => {
      queryCount++;
      return {
        data: attempts.map(value => ({
          event_id: value.id,
          body: value.body,
          event_ns: value.time,
        })),
      };
    },
    waitFor: async callback => assert.equal(await callback(), true),
  });
  const before = BigInt(Date.now()) * 1_000_000n;
  const held = producer.prepare('ui-held');
  assert.ok(
    BigInt(held.timestamp) >= before &&
      BigInt(held.timestamp) <= BigInt(Date.now()) * 1_000_000n + 123n,
  );
  assert.equal(attempts.length, 0);
  assert.equal(queryCount, 0);
  const original = JSON.stringify(events.get(held.id).payload);
  assert.throws(() => producer.prepare(held.id), /new producer ID/);
  const delivered = await producer.deliver(held.id);
  assert.deepEqual(
    { ...delivered, deliveredAt: undefined },
    { ...held, deliveredAt: undefined },
  );
  assert.equal(attempts.length, 1);
  assert.equal(JSON.stringify(attempts[0].payload), original);
  assert.equal(attempts[0].time, held.timestamp);
  assert.equal(attempts[0].payloadSha256, held.payloadSha256);
  assert.equal(queryCount, 1);
  await assert.rejects(producer.deliver(held.id), /undelivered prepared/);
  const mutated = producer.prepare('ui-mutated');
  events.get(mutated.id).payload.extra = 'tampered';
  await assert.rejects(producer.deliver(mutated.id), /remain original/);
  assert.equal(
    attempts.length,
    1,
    'Mutated held payload never reaches transport',
  );
});

const fixture = () => {
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `ui-${index}`,
    body: `owned:ui-${index}`,
    timestamp: String(100 + index),
    payloadSha256: 'a'.repeat(64),
    preparedAt: new Date(0).toISOString(),
  }));
  const findings = ['ALERT', 'OK'].map((state, index) => ({
    state,
    fired: state === 'ALERT',
    executionId: state,
    ruleVersion: 2,
    lastValues: [
      {
        startTime: new Date(index * 60000).toISOString(),
        count: index === 0 ? 2 : 0,
      },
    ],
  }));
  const receipts = ['ALERT', 'OK'].map((state, index) => ({
    key: `key-${state}`,
    acknowledgedStatus: 200,
    body: JSON.stringify({
      state,
      eventId: 'same-incident',
      startTime: String(index * 60000),
      endTime: String((index + 1) * 60000),
    }),
  }));
  return {
    journey: {
      status: 'passed',
      sourceId: 'source',
      dashboardId: 'dashboard',
      detectionId: 'detection',
      browser: {
        status: 'passed',
        sourceId: 'source',
        dashboardId: 'dashboard',
        detectionId: 'detection',
        search: {
          offline: events[0],
          live: events[1],
          preparedOffline: { ...events[0] },
          fixedWindow: { from: 0, to: 1000 },
          offlineAt: new Date(2000).toISOString(),
          reconnectedAt: new Date(3000).toISOString(),
        },
        dashboard: {
          manual: events[2],
          live: events[3],
          persisted: {
            id: 'dashboard',
            tiles: [{ config: { source: 'source' } }],
          },
        },
        alert: {
          prepared: { events: events.slice(4), boundary: 60000 },
          disabled: { receipts: [], findings: [], executions: [] },
          repeatTriggerUnchanged: true,
          repeatRecoveryUnchanged: true,
          previewHadNoDelivery: true,
          recovered: {
            rule: {
              _id: 'detection',
              state: 'OK',
              version: 2,
              query: { sourceId: 'source' },
            },
            findings,
            executions: findings.map((finding, index) => ({
              _id: finding.executionId,
              status: 'completed',
              windowStart: new Date((index + 1) * 60000).toISOString(),
              notifications: [
                {
                  key: `key-${finding.state}`,
                  state: finding.state,
                  status: 'acknowledged',
                },
              ],
            })),
          },
        },
      },
    },
    attempts: events.map(event => ({
      id: event.id,
      body: event.body,
      time: event.timestamp,
      payloadSha256: event.payloadSha256,
      attemptedAt: new Date(2100).toISOString(),
      completedAt: new Date(2200).toISOString(),
      outcome: 'accepted',
    })),
    rows: events.map(event => ({
      event_id: event.id,
      body: event.body,
      event_ns: event.timestamp,
    })),
    receipts,
  };
};

test('integrated join requires real ACKs, original physical rows and matching acknowledged executions', () => {
  assert.equal(verifyIntegratedJourney(fixture()).status, 'passed');
  const changes = [
    value => {
      value.journey.browser.search.preparedOffline.timestamp = 'different';
    },
    value => {
      value.journey.browser.search.preparedOffline.payloadSha256 = 'different';
    },
    value => {
      value.journey.browser.search.fixedWindow.to = 4000;
    },
    value => {
      value.journey.browser.search.fixedWindow.from = 1;
    },
    value => {
      value.attempts[0].attemptedAt = new Date(1900).toISOString();
    },
    value => {
      value.attempts[0].completedAt = new Date(3100).toISOString();
    },
    value => {
      value.attempts[0].outcome = 'ambiguous';
    },
    value => {
      value.attempts.push(value.attempts[0]);
    },
    value => {
      value.rows.shift();
    },
    value => {
      value.rows[0].body = 'other-body';
    },
    value => {
      value.rows[0].event_ns = 'different-nanosecond';
    },
    value => {
      value.journey.browser.sourceId = 'another-source';
    },
    value => {
      value.journey.browser.dashboard.persisted.tiles[0].config.source =
        'another-source';
    },
    value => {
      value.journey.browser.alert.disabled.findings.push({});
    },
    value => {
      value.journey.browser.alert.previewHadNoDelivery = false;
    },
    value => {
      value.receipts[1].key = value.receipts[0].key;
    },
    value => {
      value.receipts[1].body = JSON.stringify({
        state: 'OK',
        eventId: 'other-incident',
      });
    },
    value => {
      value.journey.browser.alert.recovered.executions[0].notifications[0].status =
        'pending';
    },
    value => {
      value.journey.browser.alert.recovered.findings[1].fired = true;
    },
    value => {
      value.journey.browser.alert.recovered.rule.query.sourceId =
        'another-source';
    },
  ];
  for (const change of changes) {
    const value = fixture();
    change(value);
    assert.throws(() => verifyIntegratedJourney(value));
  }
});

test('raw duplicates stay visible rather than being deduplicated for acceptance', () => {
  const value = fixture();
  value.rows.push({ ...value.rows[0] });
  assert.equal(verifyIntegratedJourney(value).physicalRows, 7);
  value.rows.at(-1).body = 'corrupt replay';
  assert.throws(() => verifyIntegratedJourney(value));
});

test('app identity includes application, common code and root build inputs', () => {
  const entries = [
    'packages/app/pages/search.tsx',
    'packages/common-utils/src/types.ts',
    'package.json',
    'yarn.lock',
    'CHANGELOG.md',
    'scripts/unrelated.mjs',
  ].map(path => ({ path, mode: '100644', sha256: 'before' }));
  const identity = appSourceIdentity(entries);
  for (let index = 0; index < entries.length - 1; index++) {
    const changed = structuredClone(entries);
    changed[index].sha256 = 'after';
    assert.notEqual(appSourceIdentity(changed), identity);
  }
  entries.at(-1).sha256 = 'after';
  assert.equal(appSourceIdentity(entries), identity);
});

test('app executable artifact verification rejects byte drift, missing build and escaping symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clicksec-release-artifacts-'));
  try {
    const directory = join(root, 'packages/app/.next');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'BUILD_ID'), 'owned-production-build');
    await writeFile(join(directory, 'server.js'), 'owned-executable');
    await mkdir(join(root, 'packages/app/public'));
    await writeFile(
      join(root, 'packages/app/public/asset.js'),
      'owned-public-script',
    );
    const manifest = { entries: [] };
    const record = {
      sourceIdentity: appSourceIdentity([]),
      artifacts: await artifactHashes(root, [
        'packages/app/.next',
        'packages/app/public',
      ]),
    };
    await verifyAppArtifacts(root, manifest, record);
    await writeFile(
      join(root, 'packages/app/public/asset.js'),
      'different-public-script',
    );
    await assert.rejects(
      verifyAppArtifacts(root, manifest, record),
      /bytes changed/u,
    );
    await writeFile(
      join(root, 'packages/app/public/asset.js'),
      'owned-public-script',
    );
    await writeFile(join(directory, 'server.js'), 'different-executable');
    await assert.rejects(
      verifyAppArtifacts(root, manifest, record),
      /bytes changed/u,
    );
    await writeFile(join(directory, 'server.js'), 'owned-executable');
    const missing = structuredClone(record);
    delete missing.artifacts['packages/app/.next/BUILD_ID'];
    await assert.rejects(verifyAppArtifacts(root, manifest, missing));
    await symlink('/dev/null', join(directory, 'escape'));
    await assert.rejects(
      artifactHashes(root, ['packages/app/.next']),
      /symlinks/u,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test('integrated join retains later unscheduled windows and joins only the exact acknowledged transitions', () => {
  const value = fixture();
  const recovered = value.journey.browser.alert.recovered;
  recovered.findings.push({
    state: 'OK',
    fired: false,
    executionId: 'later-OK',
    ruleVersion: 2,
    lastValues: [{ startTime: new Date(120000).toISOString(), count: 0 }],
  });
  recovered.executions.push({
    _id: 'later-OK',
    status: 'completed',
    windowStart: new Date(180000).toISOString(),
    notifications: [],
  });
  assert.equal(verifyIntegratedJourney(value).status, 'passed');
  assert.equal(recovered.findings.length, 3);
});

test('integrated join rejects any additional acknowledged execution even without an additional capture', () => {
  const value = fixture();
  const recovered = value.journey.browser.alert.recovered;
  recovered.executions.push({
    _id: 'rogue-OK',
    status: 'completed',
    windowStart: new Date(180000).toISOString(),
    notifications: [structuredClone(recovered.executions[1].notifications[0])],
  });
  assert.throws(() => verifyIntegratedJourney(value));
});

test('integrated join rejects wrong acknowledged evaluation windows and values', () => {
  for (const mutate of [
    value => {
      value.journey.browser.alert.recovered.findings[1].lastValues[0].count = 3;
    },
    value => {
      value.journey.browser.alert.recovered.executions[1].windowStart =
        new Date(180000).toISOString();
    },
    value => {
      const body = JSON.parse(value.receipts[1].body);
      body.startTime = '60001';
      value.receipts[1].body = JSON.stringify(body);
    },
  ]) {
    const value = fixture();
    mutate(value);
    assert.throws(() => verifyIntegratedJourney(value));
  }
});
