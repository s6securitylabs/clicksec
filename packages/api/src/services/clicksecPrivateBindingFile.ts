import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

/** Read a bounded operator-owned secret file from the inspected descriptor.
 * Callers deliberately replace every failure with their own generic error.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- This boundary must inspect the operator path and every parent before reading the same descriptor. */
export async function readClicksecPrivateBindingFile(
  path: string,
): Promise<string> {
  await validateClicksecPrivateParent(path);
  const apiUid = process.getuid?.();
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await fd.stat();
    if (
      !metadata.isFile() ||
      (metadata.uid !== apiUid && metadata.uid !== 0) ||
      (metadata.mode & 0o077) !== 0
    )
      throw new Error('Unsafe private binding file');
    if (metadata.size === 0 || metadata.size > 1024 * 1024)
      throw new Error('Invalid private binding size');
    return await fd.readFile({ encoding: 'utf8' });
  } finally {
    await fd.close();
  }
}

export async function validateClicksecPrivateParent(
  path: string,
): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Invalid private binding path');
  const apiUid = process.getuid?.();
  if (apiUid == null) throw new Error('Missing process owner');
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const parent = await lstat(directory);
    const rootSticky =
      parent.uid === 0 &&
      (parent.mode & 0o1000) !== 0 &&
      (parent.mode & 0o002) !== 0;
    if (
      !parent.isDirectory() ||
      (parent.uid !== apiUid && parent.uid !== 0) ||
      ((parent.mode & 0o022) !== 0 && !rootSticky)
    )
      throw new Error('Unsafe private binding parent');
    if (directory === dirname(directory)) break;
  }
}

const absent = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

/** Root/API-owned packaged schema is public, but must not be writable by peers. */
export async function readClicksecOwnedSchemaFile(
  path: string,
): Promise<string> {
  await validateClicksecPrivateParent(path);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await file.stat();
    if (
      !metadata.isFile() ||
      (metadata.uid !== 0 && metadata.uid !== process.getuid?.()) ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size === 0 ||
      metadata.size > 1024 * 1024
    )
      throw new Error('Unsafe managed schema');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** Publish secret bytes atomically while preserving descriptor/ownership fences. */
export async function writeClicksecPrivateBindingFile(
  path: string,
  encoded: string,
): Promise<void> {
  await validateClicksecPrivateParent(path);
  try {
    await readClicksecPrivateBindingFile(path);
  } catch (error) {
    if (!absent(error)) throw error;
  }
  if (Buffer.byteLength(encoded) > 1024 * 1024)
    throw new Error('Private binding capacity exceeded');
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  const file = await open(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await file.writeFile(encoded);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const parent = await open(
      dirname(path),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await unlink(temporary).catch(error => {
      if (!absent(error)) throw error;
    });
  }
}

export async function prepareClicksecPrivateBindingLock(
  path: string,
): Promise<string> {
  await validateClicksecPrivateParent(path);
  const lock = `${path}.lock`;
  const file = await open(
    lock,
    constants.O_CREAT |
      constants.O_RDWR |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const metadata = await file.stat();
    if (
      !metadata.isFile() ||
      (metadata.uid !== process.getuid?.() && metadata.uid !== 0) ||
      (metadata.mode & 0o077) !== 0
    )
      throw new Error('Unsafe registry lock');
  } finally {
    await file.close();
  }
  return lock;
}

/** Ephemeral production signing files remain inode-bound, private and bounded. */
export async function createClicksecPrivateWorkspace() {
  const directory = await mkdtemp('/tmp/clicksec-private-');
  const initial = await lstat(directory);
  const path = (leaf: string) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(leaf))
      throw new Error('Invalid private workspace leaf');
    return join(directory, leaf);
  };
  const check = async () => {
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.uid !== process.getuid?.() ||
      (current.mode & 0o077) !== 0 ||
      current.ino !== initial.ino ||
      current.dev !== initial.dev
    )
      throw new Error('Private workspace identity changed');
  };
  return {
    directory,
    path,
    write: async (leaf: string, contents: string | Uint8Array) => {
      await check();
      if (
        (typeof contents === 'string'
          ? Buffer.byteLength(contents)
          : contents.byteLength) >
        1024 * 1024
      )
        throw new Error('Private workspace input exceeds its bound');
      const file = await open(
        path(leaf),
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(contents);
      } finally {
        await file.close();
      }
    },
    readPublic: async (leaf: string) => {
      await check();
      return readClicksecOwnedSchemaFile(path(leaf));
    },
    close: async () => {
      await check();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
/* eslint-enable security/detect-non-literal-fs-filename */
