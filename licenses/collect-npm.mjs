// Writes the licence texts of the npm packages that the web page and the API use.
//   node collect-npm.mjs OUTPUT STANDALONE WORKSPACE...
// Run it while node_modules is complete: the finished web page is one packed
// file, and Next.js leaves most licence files behind when it copies packages to
// its STANDALONE folder. What is there is listed too, also build tools. Give -
// when there is no such folder.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const [output, standalone, ...workspaces] = process.argv.slice(2);
if (!workspaces.length)
  throw new Error('usage: collect-npm.mjs OUTPUT STANDALONE WORKSPACE...');

const LICENCE =
  /^(licen[sc]e|copying|notice|copyright|third[-_]party)([-._].*)?$/i;
const read = folder =>
  JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));

// Also below the top folder: packages such as next hold packed copies of others.
function licenceFiles(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    if (entry.isDirectory())
      return entry.name === 'node_modules' ? [] : licenceFiles(path);
    return entry.isFile() &&
      LICENCE.test(entry.name) &&
      !/\.([cm]?[jt]sx?|map|json)$/i.test(entry.name)
      ? [path]
      : [];
  });
}

function find(name, from) {
  for (let folder = from; ; folder = dirname(folder)) {
    const candidate = join(folder, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (folder === dirname(folder)) return undefined;
  }
}

// Next.js copies packages to the same place below its own folder.
function copiedPackages(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    if (!entry.isDirectory()) return [];
    const isPackage =
      /(^|\/)node_modules\/(@[^/]+\/)?[^/@.][^/]*$/.test(path) &&
      existsSync(join(path, 'package.json'));
    return [
      ...(isPackage ? [resolve(relative(standalone, path))] : []),
      ...copiedPackages(path),
    ];
  });
}

const seen = new Set();
const queue = workspaces.map(workspace => resolve(workspace));
const copied = standalone === '-' ? [] : copiedPackages(standalone);
const users = new Map();
const without = [];
const packages = new Set();
while (queue.length || copied.length) {
  const withDependencies = queue.length > 0;
  const folder = withDependencies ? queue.pop() : copied.pop();
  if (seen.has(folder)) continue;
  seen.add(folder);
  const manifest = read(folder);
  const optional = {
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  };
  const wanted = withDependencies
    ? Object.keys({ ...manifest.dependencies, ...optional })
    : [];
  for (const name of wanted) {
    const next = find(name, folder);
    // Other systems have other optional packages, so those may be missing.
    if (next) queue.push(next);
    else if (!(name in optional))
      throw new Error(`${name}, needed by ${folder}, is not installed`);
  }
  const licence =
    typeof manifest.license === 'string'
      ? manifest.license
      : JSON.stringify(manifest.license ?? manifest.licenses ?? 'not stated');
  const label = `${manifest.name} ${manifest.version} (${licence})`;
  // Our own code: LICENSE and NOTICE of ClickSec cover it.
  if (licence === 'AGPL-3.0-only' || packages.has(label)) continue;
  packages.add(label);
  const files = licenceFiles(folder);
  if (!files.length) {
    const link = manifest.repository?.url ?? manifest.repository ?? '';
    const author = manifest.author?.name ?? manifest.author ?? '';
    without.push([label, author, link].filter(Boolean).join(', '));
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8').trim();
    if (!text) continue;
    const names = users.get(text) ?? [];
    if (!names.includes(label)) users.set(text, [...names, label]);
  }
}

const line = '='.repeat(79);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const parts = [...users].map(([text, names]) => [names.sort(order), text]);
parts.sort(([a], [b]) => order(a[0], b[0]));
writeFileSync(
  output,
  [
    'npm packages that ClickSec uses, and their licences.',
    'The source of each package is at https://www.npmjs.com under its name and version.',
    ...parts.map(
      ([names, text]) => `\n${line}\n${names.join('\n')}\n\n${text}`,
    ),
    `\n${line}\nThese packages have no licence file. What they state themselves:\n`,
    ...without.sort(order),
    '',
  ].join('\n'),
);
console.log(
  `${packages.size} packages, ${users.size} different texts, ${without.length} without a licence file`,
);
