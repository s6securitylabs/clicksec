import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  comparePin,
  compareVersions,
  COMPONENTS,
  findPins,
  render,
  report,
} from '../pinned-versions.mjs';

const now = new Date('2026-12-24T00:00:00Z');
const component = name => COMPONENTS.find(item => item.name === name);

const LISTS = {
  PostgreSQL: JSON.stringify([
    { major: '16', latestMinor: '16', relDate: '2026-11-12', supported: true },
    { major: '17', latestMinor: '12', relDate: '2026-11-12', supported: true },
    { major: '19', latestMinor: '0', relDate: '2026-11-19', supported: true },
    { major: '6.3', latestMinor: '2', relDate: '1998-02-23', supported: false },
  ]),
  ClickHouse:
    'v26.12.5.12-stable\t2026-12-23\nv26.11.20.1-stable\t2026-12-10\nv26.8.9.1-lts\t2026-12-01\nv26.5.3.2-stable\t2026-07-01\n',
  'OTel Collector': JSON.stringify({
    Version: 'v0.167.0',
    Time: '2026-12-10T00:21:34Z',
  }),
  'Node.js': JSON.stringify([
    { version: 'v27.0.0-alpha.0.5.0', date: '2026-12-01', lts: false },
    { version: 'v26.15.1', date: '2026-12-22', lts: 'Lithium' },
    { version: 'v26.15.0', date: '2026-12-01', lts: 'Lithium' },
    { version: 'v25.9.0', date: '2026-03-31', lts: false },
    { version: 'v22.24.0', date: '2026-12-07', lts: 'Jod' },
  ]),
  RustFS: `<feed><updated>2026-12-18T21:53:23Z</updated>
    <entry><updated>2026-12-18T22:59:42Z</updated><link href="https://github.com/rustfs/rustfs/releases/tag/1.1.0"/></entry>
    <entry><updated>2026-11-26T10:57:05Z</updated><link href="https://github.com/rustfs/rustfs/releases/tag/1.0.7"/></entry>
    <entry><updated>2026-12-13T13:06:55Z</updated><link href="https://github.com/rustfs/rustfs/releases/tag/1.1.0-preview.1"/></entry></feed>`,
};
const load = async url => LISTS[COMPONENTS.find(item => item.url === url).name];

const files = [
  {
    file: 'Dockerfile',
    text: 'ARG OTEL_COLLECTOR_VERSION=0.155.0\nARG NODE_VERSION=22.23.2\nFROM clickhouse/clickhouse-server:26.5-alpine@sha256:ab\nFROM rustfs/rustfs:1.0.0-rc.5@sha256:cd\n',
  },
  { file: 'compose.yml', text: 'image: postgres:17.11-alpine@sha256:ef\n' },
];

test('versions are ordered by number, with previews before their release', () => {
  const ordered = [
    '1.0.0-rc.1',
    '1.0.0-rc.5',
    '1.0.0-rc.10',
    '1.0.0',
    '1.0.7',
    '1.1.0-preview.1',
    '1.1.0',
    '1.10.0',
  ];
  assert.deepEqual([...ordered].reverse().sort(compareVersions), ordered);
});

test('every component is found and compared', async () => {
  const results = await report({ files, now, load });
  const facts = Object.fromEntries(
    results.map(({ name, error, versions: [row] }) => {
      assert.equal(error, undefined, name);
      return [
        name,
        [row.pinned, row.behind, row.latest.version, row.sameLine?.version],
      ];
    }),
  );
  assert.deepEqual(facts, {
    PostgreSQL: ['17.11', true, '19.0', '17.12'],
    // Only the line is in the tag, so its own patch releases do not count.
    ClickHouse: ['26.5', true, '26.11.20.1', undefined],
    'OTel Collector': ['0.155.0', true, '0.167.0', undefined],
    'Node.js': ['22.23.2', true, '26.15.0', '22.24.0'],
    RustFS: ['1.0.0-rc.5', true, '1.0.7', '1.0.7'],
  });
});

test('a release younger than seven days is only mentioned', () => {
  const rustfs = component('RustFS');
  const row = comparePin(rustfs, '1.0.7', rustfs.parse(LISTS.RustFS), now);
  assert.equal(row.behind, false);
  assert.equal(row.upcoming.version, '1.1.0');
});

test('the current version is not reported as behind', () => {
  const collector = component('OTel Collector');
  const releases = collector.parse(LISTS['OTel Collector']);
  assert.equal(comparePin(collector, '0.167.0', releases, now).behind, false);
});

test('a list that cannot be read is reported, not hidden', async () => {
  const results = await report({
    files,
    now,
    load: async url => {
      if (url.includes('nodejs.org')) throw new Error('HTTP 503');
      if (url.includes('rustfs')) return '<html>moved</html>';
      return load(url);
    },
  });
  const errors = results.filter(result => result.error);
  assert.deepEqual(
    errors.map(({ name }) => name),
    ['Node.js', 'RustFS'],
  );
  assert.match(render(results, now), /Node\.js: could not check: HTTP 503/u);
});

test('a component with no pin is an error', async () => {
  const results = await report({ files: files.slice(0, 1), now, load });
  assert.match(results[0].error, /no pinned version was found/u);
});

test('text that only looks like an image is not a pin', () => {
  const pins = findPins([
    {
      file: 'a.yml',
      text: 'url: postgresql://postgres:secret@postgres:5432/db\nnode:fs\n',
    },
  ]);
  assert.equal(pins.get('PostgreSQL').size + pins.get('Node.js').size, 0);
});
