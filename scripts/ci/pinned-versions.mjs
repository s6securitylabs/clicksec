#!/usr/bin/env node
/**
 * Report which pinned versions are behind the newest release.
 *
 *   node scripts/ci/pinned-versions.mjs          # a table for people
 *   node scripts/ci/pinned-versions.mjs --json   # the same facts for a script
 *
 * It reads the versions from the tracked image files, Compose files and shell
 * scripts, then reads five public release lists. It needs no login and changes
 * nothing. Being behind is not an error: the exit code is 0. It is 2 only when a
 * list could not be read or a pin was not found, so that a scheduled run does
 * not stay silent when it has stopped working.
 *
 * A release counts once it is seven days old, as we do not take newer ones.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_AGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;

const VERSION = String.raw`v?(\d+(?:\.\d+)*(?:-(?:rc|preview|beta|alpha)[.\d]*)?)`;

const rowsOf = (text, pattern, map) => {
  const rows = [...text.matchAll(pattern)].map(map);
  if (rows.length === 0) throw new Error('the release list has a new format');
  return rows;
};

/** Each source returns [{ version, date, preview?, longTerm? }]. */
export const COMPONENTS = [
  {
    name: 'PostgreSQL',
    // postgres:5432 is an address, not an image.
    pins: [new RegExp(String.raw`\bpostgres:(?!5432\b)${VERSION}`, 'gu')],
    line: 1,
    url: 'https://www.postgresql.org/versions.json',
    parse: text =>
      JSON.parse(text)
        .filter(row => row.supported)
        .map(row => ({
          version: `${row.major}.${row.latestMinor}`,
          date: row.relDate,
        })),
  },
  {
    name: 'ClickHouse',
    pins: [
      new RegExp(String.raw`\bclickhouse/clickhouse-server:${VERSION}`, 'gu'),
      new RegExp(String.raw`^ARG CLICKHOUSE_VERSION=${VERSION}`, 'gmu'),
    ],
    // The image tags name only the release line; the digest fixes the build.
    line: 2,
    url: 'https://raw.githubusercontent.com/ClickHouse/ClickHouse/master/utils/list-versions/version_date.tsv',
    parse: text =>
      rowsOf(
        text,
        /^v([\d.]+)-(stable|lts)\t(\d{4}-\d\d-\d\d)$/gmu,
        ([, version, kind, date]) => ({
          version,
          date,
          longTerm: kind === 'lts',
        }),
      ),
  },
  {
    name: 'OTel Collector',
    pins: [
      new RegExp(String.raw`^ARG OTEL_COLLECTOR_VERSION=${VERSION}`, 'gmu'),
    ],
    line: 2,
    url: 'https://proxy.golang.org/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/clickhouseexporter/@latest',
    parse: text => {
      const row = JSON.parse(text);
      return [{ version: row.Version.slice(1), date: row.Time.slice(0, 10) }];
    },
  },
  {
    name: 'Node.js',
    pins: [
      new RegExp(String.raw`\bnode:${VERSION}`, 'gu'),
      new RegExp(String.raw`^ARG NODE_VERSION=${VERSION}`, 'gmu'),
    ],
    line: 1,
    longTermOnly: true,
    url: 'https://nodejs.org/dist/index.json',
    parse: text =>
      JSON.parse(text).map(row => ({
        version: row.version.slice(1),
        date: row.date,
        preview: row.version.includes('-'),
        longTerm: Boolean(row.lts),
      })),
  },
  {
    name: 'RustFS',
    pins: [new RegExp(String.raw`\brustfs/rustfs:${VERSION}`, 'gu')],
    line: 2,
    url: 'https://github.com/rustfs/rustfs/releases.atom',
    parse: text =>
      rowsOf(
        text,
        /<entry>[\s\S]*?<updated>(\d{4}-\d\d-\d\d)[\s\S]*?\/releases\/tag\/v?([^"]+)"/gu,
        ([, date, version]) => ({
          version,
          date,
          preview: version.includes('-'),
        }),
      ),
  },
];

const parts = version => {
  const [numbers, preview] = version.split('-', 2);
  return {
    numbers: numbers.split('.').map(Number),
    preview: preview
      ?.split('.')
      .map(part => (/^\d+$/u.test(part) ? +part : part)),
  };
};

/** Negative when a is older than b. A preview is older than its release. */
export function compareVersions(a, b) {
  const [left, right] = [parts(a), parts(b)];
  const length = Math.max(left.numbers.length, right.numbers.length);
  for (let i = 0; i < length; i++) {
    const difference = (left.numbers[i] ?? 0) - (right.numbers[i] ?? 0);
    if (difference !== 0) return difference;
  }
  if (!left.preview || !right.preview)
    return Number(!left.preview) - Number(!right.preview);
  for (
    let i = 0;
    i < Math.max(left.preview.length, right.preview.length);
    i++
  ) {
    const [x, y] = [left.preview[i], right.preview[i]];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

const lineOf = (version, length) =>
  parts(version).numbers.slice(0, length).join('.');

const newest = releases =>
  releases.reduce(
    (best, row) =>
      best && compareVersions(best.version, row.version) >= 0 ? best : row,
    undefined,
  );

/** Compare one pinned version with a release list. */
export function comparePin(component, pinned, releases, now = new Date()) {
  const wanted = releases.filter(
    row =>
      !row.preview &&
      (!component.longTermOnly || row.longTerm) &&
      Number.isFinite(Date.parse(row.date)),
  );
  const oldEnough = wanted.filter(
    row => now - Date.parse(row.date) >= MIN_AGE_DAYS * DAY_MS,
  );
  const latest = newest(oldEnough);
  if (!latest) throw new Error('the release list has no usable release');
  const line = lineOf(pinned, component.line);
  const sameLine = newest(
    oldEnough.filter(row => lineOf(row.version, component.line) === line),
  );
  // A tag such as 26.5 or 22 names a whole line, so compare only that much.
  const length = parts(pinned).numbers.length;
  const isBehind = target =>
    compareVersions(
      pinned,
      pinned.includes('-') ? target.version : lineOf(target.version, length),
    ) < 0;
  const upcoming = newest(wanted.filter(row => !oldEnough.includes(row)));
  return {
    pinned,
    behind: isBehind(latest),
    latest,
    sameLine: sameLine && isBehind(sameLine) ? sameLine : undefined,
    upcoming:
      upcoming && compareVersions(upcoming.version, latest.version) > 0
        ? upcoming
        : undefined,
  };
}

/** Find every pinned version: Map(component name -> Map(version -> files)). */
export function findPins(files) {
  const found = new Map(COMPONENTS.map(({ name }) => [name, new Map()]));
  for (const { file, text } of files)
    for (const { name, pins } of COMPONENTS)
      for (const pattern of pins)
        for (const [, version] of text.matchAll(pattern)) {
          const places = found.get(name);
          if (!places.has(version)) places.set(version, new Set());
          places.get(version).add(file);
        }
  return found;
}

function trackedFiles(root) {
  const result = spawnSync(
    'git',
    [
      'ls-files',
      '--',
      '*Dockerfile*',
      '*.yml',
      '*.yaml',
      '*.sh',
      ':!.planning',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ls-files: ${result.stderr}`);
  return result.stdout
    .split('\n')
    .filter(Boolean)
    .map(file => ({ file, text: readFileSync(path.join(root, file), 'utf8') }));
}

async function fetchText(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export async function report({ files, now = new Date(), load = fetchText }) {
  const pins = findPins(files);
  return Promise.all(
    COMPONENTS.map(async component => {
      const { name, url } = component;
      const places = [...pins.get(name)].sort(([a], [b]) =>
        compareVersions(a, b),
      );
      if (places.length === 0)
        return {
          name,
          url,
          error: 'no pinned version was found',
          versions: [],
        };
      try {
        const releases = component.parse(await load(url));
        return {
          name,
          url,
          versions: places.map(([version, where]) => ({
            ...comparePin(component, version, releases, now),
            files: [...where].sort(),
          })),
        };
      } catch (error) {
        return {
          name,
          url,
          error: `could not check: ${error.message}`,
          versions: places.map(([pinned, where]) => ({
            pinned,
            files: [...where].sort(),
          })),
        };
      }
    }),
  );
}

const show = release => `${release.version} (${release.date})`;

export function render(results, now = new Date()) {
  const lines = [`Pinned versions on ${now.toISOString().slice(0, 10)}`, ''];
  for (const { name, error, versions } of results) {
    if (error) lines.push(`${name}: ${error}`);
    for (const row of versions) {
      if (!error) {
        const notes = [
          row.behind ? `BEHIND, newest is ${show(row.latest)}` : 'up to date',
        ];
        if (row.sameLine && row.sameLine.version !== row.latest.version)
          notes.push(`newest of the same line is ${show(row.sameLine)}`);
        if (row.upcoming)
          notes.push(
            `${show(row.upcoming)} is less than ${MIN_AGE_DAYS} days old`,
          );
        lines.push(`${name} ${row.pinned}: ${notes.join('; ')}`);
      } else lines.push(`  pinned: ${row.pinned}`);
      for (const file of row.files) lines.push(`    ${file}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const now = new Date();
  const results = await report({ files: trackedFiles(root), now });
  console.log(
    process.argv.includes('--json')
      ? JSON.stringify(results, null, 2)
      : render(results, now),
  );
  if (results.some(result => result.error)) process.exitCode = 2;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url))
  await main();
