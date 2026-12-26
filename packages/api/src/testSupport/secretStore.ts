import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  getPipelineCryptoRuntime,
  setPipelineCryptoRuntimeForTests,
} from '@/pipelines/secrets';

// The `age` program is only in the image. This stands in for it with the real
// key store and files on disk, so a missing or wrong key fails here too. It
// proves nothing about `age` itself.

const PRIVATE = 'AGE-SECRET-KEY-1';
const PUBLIC = 'age1';

const readKey = async (file: string, prefix: string) => {
  const text = (await readFile(file, 'utf8')).trim();
  if (!text.startsWith(prefix)) throw new Error('Not a key of this kind');
  return createHash('sha256').update(text.slice(prefix.length)).digest();
};

export const testAge = {
  encrypt: async (value: Buffer, publicPath: string) => {
    const iv = randomBytes(12);
    const key = await readKey(publicPath, PUBLIC);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  },
  decrypt: async (value: Buffer, privatePath: string) => {
    const key = await readKey(privatePath, PRIVATE);
    const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    cipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
  },
};

/** Use a new key store, or the one in `rootDir` if there is one there. */
export async function installTestSecretStore(rootDir?: string) {
  const root =
    rootDir ?? (await mkdtemp(path.join(tmpdir(), 'clicksec-test-keys-')));
  const keys = new LocalPipelineKeyStore({
    rootDir: root,
    generateAgeIdentity: async () => {
      const id = randomBytes(24).toString('hex');
      return {
        identity: Buffer.from(PRIVATE + id),
        recipient: PUBLIC + id,
      };
    },
  });
  await keys.initialize();
  setPipelineCryptoRuntimeForTests({ age: testAge, keys });
  return { keys, rootDir: root };
}

/** Leaves a store that the test file has set up itself. Processes with the same
 * TEST_KEYSTORE_ROOT share one, so that one can read what another has saved. */
export async function ensureTestSecretStore() {
  try {
    getPipelineCryptoRuntime();
  } catch {
    await installTestSecretStore(process.env.TEST_KEYSTORE_ROOT);
  }
}
