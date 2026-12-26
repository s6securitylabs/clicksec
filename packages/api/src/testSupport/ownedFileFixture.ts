import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const maximumBytes = 32 * 1024 * 1024;
const missing = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';
const seedNames = new Set([
  '00002_otel_logs.sql',
  '00003_otel_metrics.sql',
  '00004_hyperdx_sessions.sql',
  '00005_otel_traces.sql',
  '00009_clicksec_event_dedup.sql',
  '00012_clicksec_archive_receipts.sql',
]);

/** Test-only filesystem boundary. Every operation checks its minted directory,
 * confines absolute paths to that directory, and rejects symlink parents.
 * Descriptor reads/writes/chmod do not follow final symlinks. Production must
 * use the stricter operator-owned private-binding boundary instead.
 */
// All fixture paths stay below an inode-pinned owned mkdtemp directory, and seed
// reads use the fixed list of file names above.
export async function createOwnedFileFixture(
  prefix: string,
  options: { parentDirectory?: string } = {},
) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(prefix))
    throw new Error('Invalid fixture prefix');
  const parent = options.parentDirectory ?? tmpdir();
  if (!isAbsolute(parent) || resolve(parent) !== parent)
    throw new Error('Invalid fixture parent');
  if (options.parentDirectory) {
    // Ancestors may include /tmp; the selected output directory must be owned.
    const ancestors: string[] = [];
    for (let value = parent; value !== dirname(value); value = dirname(value))
      ancestors.unshift(value);
    for (const value of ancestors) {
      try {
        if (!(await lstat(value)).isDirectory())
          throw new Error('Unsafe fixture parent');
      } catch (error) {
        if (missing(error)) await mkdir(value, { mode: 0o700 });
        else throw error;
      }
    }
    const entry = await lstat(parent);
    if (
      (entry.uid !== process.getuid?.() && entry.uid !== 0) ||
      (entry.mode & 0o022) !== 0
    )
      throw new Error('Unsafe fixture parent ownership or mode');
  }
  const directory = await mkdtemp(join(parent, prefix));
  const initial = await lstat(directory);
  let closed = false;
  const path = (name = '') => {
    if (name === '') return directory;
    if (
      isAbsolute(name) ||
      name
        .split('/')
        .some(
          part =>
            !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..',
        )
    )
      throw new Error('Invalid fixture relative path');
    return join(directory, name);
  };
  const checkRoot = async () => {
    if (closed) throw new Error('Fixture is closed');
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.ino !== initial.ino ||
      current.dev !== initial.dev
    )
      throw new Error('Fixture directory identity changed');
  };
  const checkPath = async (target: string, allowMissingParents = false) => {
    await checkRoot();
    const name = relative(directory, target);
    if (
      !isAbsolute(target) ||
      resolve(target) !== target ||
      path(name) !== target
    )
      throw new Error('Path is outside the owned fixture');
    for (
      let parent = dirname(target);
      parent !== directory && target !== directory;
      parent = dirname(parent)
    ) {
      try {
        const entry = await lstat(parent);
        if (!entry.isDirectory())
          throw new Error('Fixture parent is not a directory');
      } catch (error) {
        if (!(allowMissingParents && missing(error))) throw error;
      }
    }
  };
  const regularFile = async (target: string, flags: number, mode?: number) => {
    await checkPath(target);
    const file = await open(
      target,
      flags | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      mode,
    );
    try {
      const entry = await file.stat();
      if (
        !entry.isFile() ||
        entry.nlink !== 1 ||
        (entry.uid !== initial.uid && entry.uid !== 0) ||
        entry.size > maximumBytes
      )
        throw new Error('Unsafe fixture file');
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  };
  const readBytes = async (target: string) => {
    const file = await regularFile(target, constants.O_RDONLY);
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      while (length <= maximumBytes) {
        const chunk = Buffer.alloc(
          Math.min(64 * 1024, maximumBytes + 1 - length),
        );
        const { bytesRead } = await file.read(chunk, 0, chunk.length, length);
        if (bytesRead === 0) return Buffer.concat(chunks, length);
        length += bytesRead;
        chunks.push(chunk.subarray(0, bytesRead));
      }
      throw new Error('Fixture read exceeds its bound');
    } finally {
      await file.close();
    }
  };
  const metadataFile = async (target: string) => {
    await checkPath(target);
    const file = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const entry = await file.stat();
      if (
        (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) ||
        (entry.uid !== initial.uid && entry.uid !== 0)
      )
        throw new Error('Unsafe fixture metadata target');
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  };
  return {
    directory,
    path,
    readBytes,
    read: async (target: string) => (await readBytes(target)).toString('utf8'),
    write: async (
      target: string,
      value: string | Uint8Array,
      options: { mode?: number; exclusive?: boolean } = {},
    ) => {
      if (
        (typeof value === 'string'
          ? Buffer.byteLength(value)
          : value.byteLength) > maximumBytes
      )
        throw new Error('Fixture write exceeds its bound');
      const file = await regularFile(
        target,
        constants.O_WRONLY |
          constants.O_CREAT |
          (options.exclusive ? constants.O_EXCL : 0),
        options.mode ?? 0o600,
      );
      try {
        // Truncate only after descriptor ownership/type/link checks.
        await file.truncate(0);
        await file.writeFile(value);
      } finally {
        await file.close();
      }
    },
    mkdir: async (
      target: string,
      options: { mode?: number; recursive?: boolean } = {},
    ) => {
      await checkPath(target, options.recursive === true);
      try {
        if (!(await lstat(target)).isDirectory())
          throw new Error('Unsafe fixture directory target');
      } catch (error) {
        if (!missing(error)) throw error;
      }
      await mkdir(target, {
        mode: options.mode ?? 0o700,
        recursive: options.recursive,
      });
      return target;
    },
    stat: async (target: string) => {
      await checkPath(target);
      return lstat(target);
    },
    chmod: async (target: string, mode: number) => {
      const file = await metadataFile(target);
      try {
        await file.chmod(mode);
      } finally {
        await file.close();
      }
    },
    chown: async (target: string, uid: number, gid: number) => {
      const file = await metadataFile(target);
      try {
        await file.chown(uid, gid);
      } finally {
        await file.close();
      }
    },
    symlink: async (target: string, link: string) => {
      // An adversarial fixture may point outside; creation never reads a target.
      await checkPath(link);
      await symlink(target, link);
    },
    close: async () => {
      if (closed) return;
      await checkRoot();
      await rm(directory, { recursive: true, force: true });
      closed = true;
    },
  };
}

export async function readManagedSchemaSeed(name: string): Promise<string> {
  if (!seedNames.has(name)) throw new Error('Unknown fixture schema seed');
  return readRepositoryFixture(
    resolve(__dirname, '../../../../docker/otel-collector/schema/seed', name),
  );
}

export async function readCollectorBootstrapConfig(): Promise<string> {
  return readRepositoryFixture(
    resolve(__dirname, '../../../../docker/otel-collector/config.yaml'),
  );
}

async function readRepositoryFixture(path: string): Promise<string> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const entry = await file.stat();
    if (!entry.isFile() || entry.size > 1024 * 1024)
      throw new Error('Invalid fixture schema seed');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}
