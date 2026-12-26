import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync as readFileBytes,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { confinedPath, sha256 } from './clicksec-workspace-preflight.mjs';

const json = path => JSON.parse(readFileSync(path, 'utf8'));

export const excludedCandidateSource = name =>
  name
    .split('/')
    .some(
      part =>
        part.startsWith('.env') ||
        [
          '.git',
          '.aws',
          '.ssh',
          '.codex',
          '.agents',
          'credentials',
          'keystore',
          'secrets',
        ].includes(part.toLowerCase()) ||
        /^(?:id_rsa|id_ed25519|credentials\.json)$/iu.test(part) ||
        /\.(?:pem|key|p12|pfx|jks|keystore)$/iu.test(part),
    ) ||
  (!isAbsolute(name) && name.split('/').includes('private')) ||
  name.includes('independent-acceptance');

const readFileSync = (path, ...options) => {
  if (
    excludedCandidateSource(path) ||
    excludedCandidateSource(realpathSync(path))
  )
    throw new Error(`Denied physical content path before read: ${path}`);
  return readFileBytes(path, ...options);
};

function assertSourceRoot(root) {
  if (
    excludedCandidateSource(root) ||
    lstatSync(root).isSymbolicLink() ||
    excludedCandidateSource(realpathSync(root))
  )
    throw new Error('Denied or symlinked source root before content read');
}

export function candidateSourcePath(root, name) {
  if (excludedCandidateSource(name))
    throw new Error(`Denied candidate source before content read: ${name}`);
  root = resolve(root);
  assertSourceRoot(root);
  const path = confinedPath(root, name);
  let parent = root;
  for (const part of relative(root, path).split('/').slice(0, -1)) {
    parent = join(parent, part);
    try {
      if (lstatSync(parent).isSymbolicLink())
        throw new Error('Candidate source ancestors must not be symlinks');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return path;
}

export function workspaceDirectories(root) {
  // This repository's explicit packages/* workspace contract.
  const manifest = json(join(root, 'package.json'));
  if (JSON.stringify(manifest.workspaces) !== JSON.stringify(['packages/*'])) {
    throw new Error(
      'Unsupported workspace layout; explicit implementation required',
    );
  }
  return readdirSync(join(root, 'packages'))
    .sort()
    .filter(name => existsSync(join(root, 'packages', name, 'package.json')))
    .map(name => `packages/${name}`);
}

export function packageManagerMetadata(root) {
  const manager = json(join(root, 'package.json')).packageManager;
  if (!/^yarn@\d+\.\d+\.\d+$/u.test(manager ?? '')) {
    throw new Error('An exact project-pinned Yarn version is required');
  }
  const metadata = [
    'node_modules/.yarn-state.yml',
    '.yarn/install-state.gz',
  ].map(path => {
    const source = confinedPath(root, path);
    if (
      !existsSync(source) ||
      !lstatSync(source).isFile() ||
      lstatSync(source).isSymbolicLink()
    ) {
      throw new Error(`Required package-manager metadata is missing: ${path}`);
    }
    const bytes = readFileSync(source);
    return { path, source, sha256: sha256(bytes), bytes: bytes.length };
  });
  return { packageManager: manager, packageManagerMetadata: metadata };
}

export function dependencyTopology(root) {
  root = resolve(root);
  const workspaces = Object.fromEntries(
    workspaceDirectories(root).map(path => [
      json(join(root, path, 'package.json')).name,
      path,
    ]),
  );
  const entries = [];
  for (const scope of ['', ...Object.values(workspaces)]) {
    const modules = join(root, scope, 'node_modules');
    if (!existsSync(modules)) continue;
    const names = readdirSync(modules)
      .sort()
      .flatMap(name => {
        if (name.startsWith('.')) return [];
        return name.startsWith('@')
          ? readdirSync(join(modules, name))
              .sort()
              .map(p => `${name}/${p}`)
          : [name];
      });
    for (const name of names) {
      const path = join(modules, name);
      const manifest = join(path, 'package.json');
      if (!existsSync(manifest))
        throw new Error(
          `Installed dependency lacks manifest: ${scope}/${name}`,
        );
      const bytes = readFileSync(manifest);
      const pkg = JSON.parse(bytes);
      const workspace = workspaces[pkg.name];
      if (
        workspace &&
        realpathSync(path) !== realpathSync(join(root, workspace))
      ) {
        throw new Error(
          `Installed workspace alias does not match canonical workspace: ${name}`,
        );
      }
      entries.push({
        scope,
        name,
        version: pkg.version,
        packageSha256: sha256(bytes),
        target: realpathSync(path),
        workspace: workspace ?? null,
      });
    }
    const bin = join(modules, '.bin');
    if (existsSync(bin)) {
      for (const name of readdirSync(bin).sort()) {
        const path = join(bin, name);
        if (!lstatSync(path).isSymbolicLink())
          throw new Error('Unsupported non-symlink installed executable');
        entries.push({
          scope,
          name: `.bin/${name}`,
          target: realpathSync(path),
          executableSha256: sha256(readFileSync(realpathSync(path))),
          workspace: null,
        });
      }
    }
  }
  return { workspaces, entries, ...packageManagerMetadata(root) };
}

export function verifyCandidateTopology(candidate, topology) {
  candidate = resolve(candidate);
  if (
    !Array.isArray(topology.packageManagerMetadata) ||
    topology.packageManagerMetadata.length !== 2
  ) {
    throw new Error('Candidate package-manager metadata missing or changed');
  }
  for (const entry of topology.packageManagerMetadata) {
    const path = confinedPath(candidate, entry.path);
    if (
      !existsSync(path) ||
      !lstatSync(path).isFile() ||
      lstatSync(path).isSymbolicLink() ||
      sha256(readFileSync(path)) !== entry.sha256 ||
      sha256(readFileSync(entry.source)) !== entry.sha256
    ) {
      throw new Error(
        `Candidate package-manager metadata missing or changed: ${entry.path}`,
      );
    }
  }
  for (const entry of topology.entries) {
    const path = join(candidate, entry.scope, 'node_modules', entry.name);
    const target = entry.workspace
      ? join(candidate, entry.workspace)
      : entry.target;
    if (
      !existsSync(path) ||
      !lstatSync(path).isSymbolicLink() ||
      realpathSync(path) !== realpathSync(target)
    ) {
      throw new Error(
        `Candidate dependency missing or changed: ${entry.scope}/${entry.name}`,
      );
    }
    const bytes = readFileSync(
      entry.executableSha256 ? path : join(path, 'package.json'),
    );
    if (sha256(bytes) !== (entry.executableSha256 ?? entry.packageSha256)) {
      throw new Error(
        `Candidate dependency manifest changed: ${entry.scope}/${entry.name}`,
      );
    }
  }
  for (const [name, path] of Object.entries(topology.workspaces)) {
    const alias = join(candidate, 'node_modules', name);
    if (
      !existsSync(alias) ||
      realpathSync(alias) !== realpathSync(join(candidate, path))
    ) {
      throw new Error(`Workspace alias escapes candidate: ${name}`);
    }
  }
  return true;
}

export function verifyCandidateSources(candidate, manifest) {
  for (const entry of manifest.entries) {
    if (excludedCandidateSource(entry.path))
      throw new Error(
        `Denied candidate source before content read: ${entry.path}`,
      );
  }
  const guard = candidateSourcePath(
    candidate,
    '.clicksec-workspace-resolution.cjs',
  );
  if (
    manifest.resolutionGuard?.path !== guard ||
    !existsSync(guard) ||
    !lstatSync(guard).isFile() ||
    lstatSync(guard).isSymbolicLink() ||
    sha256(readFileSync(guard)) !== manifest.resolutionGuard.sha256
  ) {
    throw new Error('Candidate workspace resolution guard missing or changed');
  }
  for (const entry of manifest.entries) {
    const path = candidateSourcePath(candidate, entry.path);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() !== (entry.mode === '120000'))
      throw new Error('Candidate source type changed');
    const bytes = stat.isSymbolicLink()
      ? Buffer.from(readlinkSync(path))
      : readFileSync(path);
    if (stat.isSymbolicLink())
      candidateSourcePath(candidate, resolve(dirname(path), bytes.toString()));
    if (sha256(bytes) !== entry.sha256)
      throw new Error(`Candidate source changed: ${entry.path}`);
  }
  return true;
}

export function createCandidate({
  root,
  destination,
  revision = 'HEAD',
  overlays = [],
}) {
  root = resolve(root);
  destination = resolve(destination);
  assertSourceRoot(root);
  if (excludedCandidateSource(destination))
    throw new Error('Denied candidate destination');
  if (existsSync(destination))
    throw new Error(
      'Candidate destination already exists; retained evidence is never replaced',
    );
  if (destination === root || destination.startsWith(`${root}/`))
    throw new Error('Candidate must be outside the canonical source directory');
  let ancestor = dirname(destination);
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  if (excludedCandidateSource(realpathSync(ancestor)))
    throw new Error('Denied physical candidate destination');
  const physical = relative(realpathSync(root), realpathSync(ancestor));
  if (
    physical === '' ||
    !(physical === '..' || physical.startsWith('../') || isAbsolute(physical))
  ) {
    throw new Error(
      'Candidate physical destination must be outside canonical source',
    );
  }
  const head = execFileSync(
    'git',
    ['rev-parse', '--verify', `${revision}^{commit}`],
    { cwd: root, encoding: 'utf8' },
  ).trim();
  const tree = execFileSync('git', ['ls-tree', '-rz', '--full-tree', head], {
    cwd: root,
  })
    .toString()
    .split('\0')
    .filter(Boolean);
  const tracked = tree.map(row => {
    const tab = row.indexOf('\t');
    const [mode, type, blob] = row.slice(0, tab).split(' ');
    if (type !== 'blob') throw new Error('Unsupported git submodule');
    return { path: row.slice(tab + 1), mode, blob };
  });
  const selectedTracked = tracked.filter(
    entry => !excludedCandidateSource(entry.path),
  );
  for (const name of overlays) {
    if (excludedCandidateSource(name))
      throw new Error(`Denied candidate overlay before content read: ${name}`);
  }
  const batch = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: selectedTracked.map(entry => entry.blob).join('\n') + '\n',
    maxBuffer: 256 * 1024 * 1024,
  });
  mkdirSync(destination, { mode: 0o700 });
  let offset = 0;
  const entries = [];
  for (const entry of selectedTracked) {
    const end = batch.indexOf(10, offset);
    const [blob, type, size] = batch
      .subarray(offset, end)
      .toString()
      .split(' ');
    if (blob !== entry.blob || type !== 'blob' || !/^\d+$/u.test(size))
      throw new Error('Git blob read failed');
    const bytes = batch.subarray(end + 1, end + 1 + Number(size));
    offset = end + 2 + Number(size);
    const path = candidateSourcePath(destination, entry.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (entry.mode === '120000') {
      candidateSourcePath(
        destination,
        resolve(dirname(path), bytes.toString()),
      );
      symlinkSync(bytes.toString(), path);
    } else
      writeFileSync(path, bytes, {
        flag: 'wx',
        mode: entry.mode === '100755' ? 0o700 : 0o600,
      });
    entries.push({
      ...entry,
      sha256: sha256(bytes),
      bytes: bytes.length,
      origin: 'git',
    });
  }
  if (offset !== batch.length)
    throw new Error('Unexpected trailing git blob data');
  for (const name of overlays) {
    const source = candidateSourcePath(root, name);
    if (lstatSync(source).isSymbolicLink() || !lstatSync(source).isFile())
      throw new Error('Overlay must be an explicit regular source file');
    const bytes = readFileSync(source);
    const destinationPath = candidateSourcePath(destination, name);
    mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
    writeFileSync(destinationPath, bytes, { mode: 0o600 });
    const entry = {
      path: name,
      mode: '100644',
      sha256: sha256(bytes),
      bytes: bytes.length,
      origin: 'selected-worktree',
    };
    const index = entries.findIndex(e => e.path === name);
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
  }
  const topology = dependencyTopology(root);
  for (const entry of topology.entries) {
    const target = entry.workspace
      ? join(destination, entry.workspace)
      : entry.target;
    const path = join(destination, entry.scope, 'node_modules', entry.name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    symlinkSync(target, path);
  }
  for (const entry of topology.packageManagerMetadata) {
    const path = confinedPath(destination, entry.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, readFileSync(entry.source), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  for (const [name, workspace] of Object.entries(topology.workspaces)) {
    const path = join(destination, 'node_modules', name);
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      symlinkSync(join(destination, workspace), path);
    }
  }
  // Shared installed dependencies are not a sandbox or read-only mount. Redirect
  // both CommonJS and ESM workspace imports through the copied candidate aliases.
  const guard = join(destination, '.clicksec-workspace-resolution.cjs');
  writeFileSync(
    guard,
    `const Module = require('node:module');
const names = ${JSON.stringify(Object.keys(topology.workspaces))};
const parentURL = ${JSON.stringify(pathToFileURL(join(destination, 'package.json')).href)};
const isWorkspace = request => names.some(name => request === name || request.startsWith(name + '/'));
const original = Module._resolveFilename;
Module._resolveFilename = function(request, parent, ...args) {
  if (isWorkspace(request)) {
    parent = module;
    if (Array.isArray(args[1]?.paths)) {
      args[1] = { ...args[1], paths: [${JSON.stringify(destination)}] };
    }
  }
  return original.call(this, request, parent, ...args);
};
// Async hooks compose with framework loaders (including Playwright's TS loader).
const esmHook = 'const names = ' + JSON.stringify(names) + ';\\n' +
  'const parentURL = ' + JSON.stringify(parentURL) + ';\\n' +
  'export async function resolve(request, context, nextResolve) {\\n' +
  '  const workspace = names.some(name => request === name || request.startsWith(name + "/"));\\n' +
  '  return nextResolve(request, workspace ? { ...context, parentURL } : context);\\n' +
  '}\\n';
Module.register('data:text/javascript,' + encodeURIComponent(esmHook), parentURL);
`,
    { mode: 0o600, flag: 'wx' },
  );
  const manifest = {
    head,
    trackedCount: tracked.length,
    excludedSourcePaths: tracked
      .filter(entry => excludedCandidateSource(entry.path))
      .map(entry => entry.path),
    entries,
    topology,
    resolutionGuard: { path: guard, sha256: sha256(readFileSync(guard)) },
    cachesLinked: false,
    dependencyContentsCopied: false,
  };
  verifyCandidateSources(destination, manifest);
  verifyCandidateTopology(destination, topology);
  writeFileSync(
    join(destination, '.clicksec-candidate-manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  return manifest;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const [destination, ...overlays] = process.argv.slice(2);
    if (!destination)
      throw new Error(
        'Usage: isolated-candidate <new-destination> [selected-source-paths]',
      );
    const manifest = createCandidate({
      root: process.cwd(),
      destination,
      overlays,
    });
    process.stdout.write(
      `${JSON.stringify({
        head: manifest.head,
        trackedCount: manifest.trackedCount,
        sourceCount: manifest.entries.length,
        dependencyCount: manifest.topology.entries.length,
        manifestSha256: sha256(
          readFileSync(join(destination, '.clicksec-candidate-manifest.json')),
        ),
      })}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `Isolated candidate preflight failed: ${error.message}\n`,
    );
    process.exitCode = 1;
  }
}
