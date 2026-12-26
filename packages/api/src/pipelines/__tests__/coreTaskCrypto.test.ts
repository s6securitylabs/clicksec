import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const recipientId = '11111111-1111-4111-8111-111111111111';
const signerId = '22222222-2222-4222-8222-222222222222';
const originalManifest = JSON.stringify({
  version: 1,
  keys: [
    [recipientId, 'recipient'],
    [signerId, 'signer'],
  ].map(([id, kind]) => ({
    id,
    kind,
    fingerprint: `synthetic:${id}`,
    state: 'active',
    createdAt: '2026-10-13T00:00:00.000Z',
    privateFile: `${id}.key`,
    publicFile: `${id}.pub`,
  })),
});
const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

let fixture: string;
let root: string;
let generate: jest.Mock;
let secrets: typeof import('../secrets');

beforeEach(async () => {
  jest.resetModules();
  fixture = await mkdtemp(path.join(tmpdir(), 'clicksec-task-crypto-'));
  root = path.join(fixture, 'original-keys');
  generate = jest.fn(async () => {
    throw new Error('Task attempted to generate a replacement recipient');
  });
  jest.doMock('../ageCli', () => ({
    PIPELINE_KEYSTORE_ROOT: root,
    FixedAgeCli: class {
      generateIdentity = generate;
    },
  }));
  secrets = jest.requireActual('../secrets');
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
  jest.dontMock('../ageCli');
});

// Scheduled core tasks open the keystore the API created and must never make
// replacement keys (src/tasks/index.ts).
const initializeOriginal = () =>
  secrets.initializeExistingPipelineCryptoRuntime();

// The read-only loader checks every key file named by the manifest. Modes are
// set explicitly so the fixture does not depend on the host umask.
const writeOriginalKeystore = async () => {
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  for (const id of [recipientId, signerId]) {
    await writeFile(path.join(root, `${id}.key`), 'synthetic-private');
    await chmod(path.join(root, `${id}.key`), 0o600);
    await writeFile(path.join(root, `${id}.pub`), 'synthetic-public');
    await chmod(path.join(root, `${id}.pub`), 0o644);
  }
  const manifest = path.join(root, 'manifest.json');
  await writeFile(manifest, originalManifest);
  await chmod(manifest, 0o600);
  return manifest;
};

test('a separate task resolves the original recipient and signer without changing their manifest', async () => {
  const manifest = await writeOriginalKeystore();
  const before = digest(await readFile(manifest));
  await initializeOriginal();
  const { keys } = secrets.getPipelineCryptoRuntime();
  expect((await keys.getActiveRecipient()).id).toBe(recipientId);
  expect((await keys.getActiveSigner()).id).toBe(signerId);
  expect(digest(await readFile(manifest))).toBe(before);
  expect(generate).not.toHaveBeenCalled();
});

test('a task refuses missing original state without making a replacement keystore', async () => {
  await expect(initializeOriginal()).rejects.toThrow();
  expect(generate).not.toHaveBeenCalled();
  expect(existsSync(root)).toBe(false);
  expect(() => secrets.getPipelineCryptoRuntime()).toThrow(
    'PipelineCryptoUnavailable',
  );
});

test('a task refuses a linked original manifest without reading it as its keystore', async () => {
  // A complete, valid keystore except that the manifest is a link to an
  // identical copy, so only the link itself can cause the refusal.
  const manifest = await writeOriginalKeystore();
  const other = path.join(fixture, 'other-manifest.json');
  await writeFile(other, originalManifest);
  await chmod(other, 0o600);
  await unlink(manifest);
  await symlink(other, manifest);
  await expect(initializeOriginal()).rejects.toThrow();
  expect(generate).not.toHaveBeenCalled();
  expect(() => secrets.getPipelineCryptoRuntime()).toThrow(
    'PipelineCryptoUnavailable',
  );
});

test('a task refuses a corrupt original manifest without generating replacement keys', async () => {
  const manifest = await writeOriginalKeystore();
  await writeFile(manifest, 'invalid-original-manifest');
  await expect(initializeOriginal()).rejects.toThrow();
  expect(await readFile(manifest, 'utf8')).toBe('invalid-original-manifest');
  expect(generate).not.toHaveBeenCalled();
  expect(() => secrets.getPipelineCryptoRuntime()).toThrow(
    'PipelineCryptoUnavailable',
  );
});

test('a task cannot regenerate keys when its original manifest disappears during initialization', async () => {
  const manifest = await writeOriginalKeystore();
  const before = (await readdir(root)).sort();
  const fs: typeof import('node:fs/promises') =
    jest.requireActual('node:fs/promises');
  const originalLstat = fs.lstat;
  // The keystore keeps its own reference to lstat, so the spy must be in
  // place before the module loads. The first lstat inspects the keystore
  // directory; the manifest is removed straight after that check passes.
  const removeOriginal = jest
    .spyOn(fs, 'lstat')
    .mockImplementationOnce(async filename => {
      const state = await originalLstat(filename);
      await unlink(manifest);
      return state;
    });
  jest.resetModules();
  secrets = jest.requireActual('../secrets');
  try {
    await expect(initializeOriginal()).rejects.toThrow();
    expect(removeOriginal).toHaveBeenCalled();
    expect(existsSync(manifest)).toBe(false);
    expect((await readdir(root)).sort()).toEqual(
      before.filter(leaf => leaf !== 'manifest.json'),
    );
    expect(generate).not.toHaveBeenCalled();
    expect(() => secrets.getPipelineCryptoRuntime()).toThrow(
      'PipelineCryptoUnavailable',
    );
  } finally {
    removeOriginal.mockRestore();
  }
});
