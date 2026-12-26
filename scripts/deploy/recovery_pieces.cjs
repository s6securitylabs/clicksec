// Runs inside a small container from the ClickSec app image, beside the live install.
// It reads volumes and writes encrypted pieces to its output. It writes nothing to disk.
//
// A piece on the output: one line {"piece": NAME, "bytes": ...}, then blocks (length in
// four bytes, data), a block of length 0, and the checksum of all blocks as text.
// A piece that the other machine has already is one line with "known": true.
'use strict';
const { spawn } = require('node:child_process');
const { createHash, createHmac } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { clearInterval, setInterval } = require('node:timers');

const AGE = '/opt/clicksec/bin/age';
const BIG_FILE = 1024 * 1024;
const GROUPS = 64;

const write = data =>
  new Promise((resolve, reject) =>
    process.stdout.write(data, error => (error ? reject(error) : resolve())),
  );
const say = value => write(JSON.stringify(value) + '\n');

const ended = (child, name) =>
  new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              signal === 'SIGKILL'
                ? `${name}: killed, most likely for lack of memory`
                : `${name} failed`,
            ),
          ),
    );
  });

// Names say nothing about the contents to somebody who does not have the salt.
const pieceName = (settings, ...facts) =>
  createHmac('sha256', settings.salt)
    .update(JSON.stringify(facts))
    .digest('hex');

/** Encrypt what `feed` writes and send it as one piece. */
const sendPiece = async (settings, name, facts, feed) => {
  if (settings.known.has(name)) {
    await say({ piece: name, known: true, ...facts });
    return;
  }
  await say({ piece: name, ...facts });
  const age = spawn(
    AGE,
    settings.recipients.flatMap(key => ['-r', key]),
    {
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const done = ended(age, 'encryption');
  // An early end of age is reported by `done`, not by the pipe into it.
  age.stdin.on('error', () => {});
  const fed = feed(age.stdin);
  fed.catch(() => age.kill());
  const sum = createHash('sha256');
  for await (const data of age.stdout) {
    for (let at = 0; at < data.length; at += BIG_FILE) {
      const block = data.subarray(at, at + BIG_FILE);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(block.length);
      sum.update(block);
      await write(length);
      await write(block);
    }
  }
  await fed;
  await done;
  settings.known.add(name);
  await write(Buffer.alloc(4));
  await write(sum.digest('hex'));
};

const archive = (folder, names, gzip) => async target => {
  if (names.some(name => name.includes('\n')))
    throw new Error('a file name with a line break is not supported');
  const flags = ['--no-recursion', '--numeric-owner', gzip ? '-czf' : '-cf'];
  const tar = spawn('tar', [...flags, '-', '-C', folder, '-T', '-'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  tar.stdin.on('error', () => {});
  tar.stdin.end(names.map(name => name + '\n').join(''));
  tar.stdout.pipe(target);
  await ended(tar, 'reading files');
};

const kindOf = state =>
  state.isDirectory()
    ? 'folder'
    : state.isFile()
      ? 'file'
      : state.isSymbolicLink()
        ? 'link'
        : 'other';

/** Everything below a folder, parents first. `skip` leaves a folder out completely. */
const walk = (root, start = '.', skip = () => false) => {
  const found = [];
  const visit = name => {
    let state;
    try {
      state = fs.lstatSync(path.join(root, name), { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return; // Removed while we looked.
      throw error;
    }
    if (skip(name, state)) return;
    const kind = kindOf(state);
    if (kind === 'other') return; // A socket or pipe holds nothing.
    found.push({
      name,
      kind,
      size: Number(state.size),
      mark:
        kind === 'folder'
          ? ''
          : [state.ino, state.size, state.mtimeNs, state.ctimeNs].join(),
    });
    if (kind !== 'folder') return;
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, name)).sort();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const child of names) visit(name === '.' ? child : `${name}/${child}`);
  };
  visit(start);
  return found;
};

/** Files that change now and then. Groups of small files that did not change are not sent again. */
const sendTree = async (settings, request) => {
  const root = `/volumes/${request.volume}`;
  for (let attempt = 1; ; attempt++) {
    const items = walk(root);
    const groups = new Map();
    for (const item of items) {
      const group =
        item.kind === 'folder'
          ? 'folders'
          : item.size >= BIG_FILE
            ? `file ${item.name}`
            : `group ${createHash('md5').update(item.name).digest()[0] % GROUPS}`;
      groups.set(group, [...(groups.get(group) ?? []), item]);
    }
    // Folders go last here and are unpacked last, so that they keep their dates.
    const order = [...groups.keys()].sort(
      (a, b) => (a === 'folders') - (b === 'folders'),
    );
    const used = [];
    let gone = false;
    for (const group of order) {
      const members = groups.get(group);
      const marks = members.map(item => [item.name, item.kind, item.mark]);
      const name = pieceName(settings, 'tree', request.volume, group, marks);
      if (
        !settings.known.has(name) &&
        members.some(
          item =>
            !fs.lstatSync(path.join(root, item.name), {
              throwIfNoEntry: false,
            }),
        )
      ) {
        gone = true;
        break;
      }
      await sendPiece(
        settings,
        name,
        {},
        archive(
          root,
          members.map(item => item.name),
          true,
        ),
      );
      used.push(name);
    }
    const after = new Map(walk(root).map(item => [item.name, item.mark]));
    const changed = items.filter(
      item => item.kind !== 'folder' && after.get(item.name) !== item.mark,
    );
    if (!gone && changed.length === 0) {
      await say({
        tree: used,
        bytes: items.reduce((sum, item) => sum + item.size, 0),
        files: items.filter(item => item.kind === 'file').length,
        attempts: attempt,
      });
      return;
    }
    if (attempt === 5)
      throw new Error(`the files of ${request.label} kept changing`);
    await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
  }
};

const PART = /^store\/[^/]+\/[^/]+\/[^/]+_\d+_\d+_\d+(_\d+)?$/;
const LEFT_OUT = new Set([
  'shadow',
  'tmp',
  'backups',
  'preprocessed_configs',
  'cores',
  'status',
]);

/** What ClickHouse keeps beside the data itself: table definitions, access and so on. */
const sendDefinitions = async (settings, request) => {
  const root = `/volumes/${request.volume}`;
  const names = walk(
    root,
    '.',
    (name, state) =>
      LEFT_OUT.has(name) ||
      (state.isDirectory() &&
        (PART.test(name) || /^store\/[^/]+\/[^/]+\/(tmp|delete)/.test(name))),
  );
  const mark = createHash('sha256')
    .update(
      JSON.stringify(
        names
          .filter(item => item.name.endsWith('.sql'))
          .map(item => [item.name, item.mark]),
      ),
    )
    .digest('hex');
  await sendPiece(
    settings,
    pieceName(settings, 'definitions', request.stamp),
    {},
    archive(
      root,
      names.map(item => item.name),
      true,
    ),
  );
  await say({
    definitions: mark,
    bytes: names.reduce((sum, item) => sum + item.size, 0),
  });
};

/** The hard links that hold parts still. No links besides ours means extra space. */
const held = root => {
  let bytes = 0;
  const visit = folder => {
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(full);
      else {
        const state = fs.lstatSync(full, { throwIfNoEntry: false });
        if (state && state.nlink === 1) bytes += state.blocks * 512;
      }
    }
  };
  visit(root);
  return bytes;
};

/** Watch the disk, and remove held parts as soon as the backup ends, however it ends. */
const guard = async (request, input) => {
  const shadow = `/volumes/${request.volume}/shadow`;
  const clean = () => {
    if (!fs.existsSync(shadow)) return 0;
    const ours = fs
      .readdirSync(shadow)
      .filter(name => name.startsWith(request.prefix));
    for (const name of ours)
      try {
        fs.rmSync(path.join(shadow, name), { recursive: true, force: true });
      } catch {
        // ClickHouse is still adding to it. We come back a second later.
      }
    return ours.length;
  };
  // The volumes can be on different disks. The tightest one counts.
  const free = () =>
    Math.min(
      ...fs.readdirSync('/volumes').map(name => {
        const state = fs.statfsSync(`/volumes/${name}`);
        return state.bavail * state.bsize;
      }),
    );
  // The database keeps old versions of records in a file of its own while it is read.
  const sizeOf = file =>
    file
      ? (fs.statSync(`/volumes/${file}`, { throwIfNoEntry: false })?.size ?? 0)
      : 0;
  const before = sizeOf(request.grows);
  await say({ guard: 'ready', cleaned: clean(), freeBytes: free() });
  let stopped = false;
  const timer = setInterval(() => {
    const now = {
      freeBytes: free(),
      heldBytes: held(shadow) + Math.max(0, sizeOf(request.grows) - before),
    };
    const reason =
      now.freeBytes < request.minFree
        ? 'free'
        : now.heldBytes > request.maxHeld
          ? 'held'
          : null;
    if (reason && !stopped) {
      stopped = true;
      clean();
    }
    if (stopped) clean();
    say(stopped ? { ...now, stopped: reason ?? 'before' } : now).catch(
      () => {},
    );
  }, 1000);
  process.stdout.on('error', () => {});
  // The input ends when the backup ends, also when it is killed.
  const last = await input.line().catch(() => null);
  clearInterval(timer);
  clean();
  if (last) return;
  // ClickHouse may still be busy with the last request to hold parts, although
  // nobody waits for the answer any more. What it then holds must go as well.
  for (let second = 0; second < 15; second++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    clean();
  }
};

const handlers = {
  tree: sendTree,
  definitions: sendDefinitions,
  // Finished parts of a table, by their place below the data folder.
  async parts(settings, request) {
    for (const part of request.parts) {
      const root = path.join(`/volumes/${request.volume}`, request.below);
      await sendPiece(
        settings,
        part.piece,
        { part: part.path },
        archive(
          root,
          walk(root, part.path).map(item => item.name),
          false,
        ),
      );
    }
    await say({ parts: request.parts.length });
  },
  async list(_settings, request) {
    const root = path.join(`/volumes/${request.volume}`, request.below);
    await say({
      list: fs.existsSync(root)
        ? walk(root, '.', name => name.split('/').length > 4)
            .filter(item => item.kind === 'folder' && PART.test(item.name))
            .map(item => item.name)
        : [],
    });
  },
  /** Which encryption keys are here in full. Never the keys themselves. */
  async keys(_settings, request) {
    const root = `/volumes/${request.volume}`;
    const file = path.join(root, 'manifest.json');
    const here = name => {
      const state = fs.lstatSync(path.join(root, path.basename(name)), {
        throwIfNoEntry: false,
      });
      return Boolean(state?.isFile() && state.size);
    };
    const records = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, 'utf8')).keys
      : [];
    await say({
      keys: records.map(key => ({
        id: key.id,
        needed: ['active', 'pending', 'retired'].includes(key.state),
        usable: here(key.privateFile) && here(key.publicFile),
      })),
    });
  },
  async seal(settings, request) {
    // The list of a copy names files and settings, so it is encrypted like the rest.
    const age = spawn(
      AGE,
      settings.recipients.flatMap(key => ['-r', key]),
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const done = ended(age, 'encryption');
    age.stdin.on('error', () => {});
    age.stdin.end(request.text);
    const parts = [];
    for await (const data of age.stdout) parts.push(data);
    await done;
    await say({ sealed: Buffer.concat(parts).toString('base64') });
  },
};

/** Lines and pieces that arrive on the input, one after the other. */
class Input {
  constructor(stream) {
    this.source = stream[Symbol.asyncIterator]();
    this.rest = Buffer.alloc(0);
  }
  async more() {
    const { value, done } = await this.source.next();
    if (done) return false;
    this.rest = this.rest.length ? Buffer.concat([this.rest, value]) : value;
    return true;
  }
  async line() {
    let end;
    while ((end = this.rest.indexOf(10)) < 0) {
      if (!(await this.more())) {
        if (this.rest.length) throw new Error('the input ended too early');
        return null;
      }
    }
    const text = this.rest.subarray(0, end).toString();
    this.rest = this.rest.subarray(end + 1);
    try {
      return JSON.parse(text);
    } catch {
      // The usual message would repeat a part of the input.
      throw new Error('the input is damaged');
    }
  }
  async *bytes(size) {
    while (size > 0) {
      if (!this.rest.length && !(await this.more()))
        throw new Error('the input ended too early');
      const data = this.rest.subarray(0, size);
      this.rest = this.rest.subarray(data.length);
      size -= data.length;
      yield data;
    }
  }
}

/** The private key comes on the input and stays in this container's memory. */
const PRIVATE_KEY = '/private/key';
const keepKey = request =>
  fs.writeFileSync(PRIVATE_KEY, request.key, { mode: 0o600 });

/** Decrypt one piece from the input into `target`, which is the input of a program. */
const openPiece = async (input, size, target) => {
  const age = spawn(AGE, ['-d', '-i', PRIVATE_KEY], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = ended(age, 'decryption (is this the right private key?)');
  age.stdin.on('error', () => {});
  target.on('error', () => {});
  age.stdout.pipe(target);
  const feed = async () => {
    for await (const data of input.bytes(size))
      if (!age.stdin.write(data))
        await Promise.race([once(age.stdin, 'drain'), done]);
    age.stdin.end();
  };
  await Promise.all([feed(), done]);
};

/** Fill the volumes of a new install. */
const unpack = async input => {
  for (let request; (request = await input.line()); ) {
    if (request.do === 'private key') {
      keepKey(request);
      continue;
    }
    if (request.do === 'keys') {
      await handlers.keys(null, request);
      continue;
    }
    const folder = `/volumes/${request.volume}`;
    const tar = spawn(
      'tar',
      [request.gzip ? '-xzpf' : '-xpf', '-', '-C', folder],
      {
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    const done = ended(tar, 'writing files (is there enough free space?)');
    await Promise.all([openPiece(input, request.size, tar.stdin), done]);
    await say({ unpacked: true });
  }
};

/** Read the sealed list of a copy. */
const unseal = async request => {
  const age = spawn(AGE, ['-d', '-i', PRIVATE_KEY], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = ended(age, 'decryption (is this the right private key?)');
  age.stdin.on('error', () => {});
  age.stdin.end(Buffer.from(request.text, 'base64'));
  const parts = [];
  for await (const data of age.stdout) parts.push(data);
  await done;
  await say({ opened: Buffer.concat(parts).toString() });
};

const settingsFrom = value => ({ ...value, known: new Set(value.known) });

const main = async () => {
  if (process.argv[2] === 'unpack') return unpack(new Input(process.stdin));
  const input = new Input(process.stdin);
  let settings;
  for (let request; (request = await input.line()); ) {
    if (request.do === 'guard') return guard(request, input);
    if (request.do === 'private key') keepKey(request);
    else if (request.do === 'unseal') await unseal(request);
    else if (request.do === 'settings') settings = settingsFrom(request);
    else await handlers[request.do](settings, request);
  }
};

module.exports = {
  Input,
  keepKey,
  openPiece,
  ended,
  pieceName,
  say,
  sendPiece,
  settingsFrom,
  walk,
  PART,
};
if (require.main === module)
  main().catch(error => {
    // Only our own messages: others could hold a path or a value.
    process.stderr.write(`${error.code ?? error.message}\n`);
    process.exit(1);
  });
