import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LocalPipelineKeyStore } from '@/pipelines/keys';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';

/** Fake codec for source compatibility fixtures; never proves age interoperability. */
export const installConnectionCryptoFixture = async (): Promise<void> => {
  const rootDir = await mkdtemp(
    path.join(tmpdir(), 'clicksec-connection-fake-crypto-'),
  );
  const keys = new LocalPipelineKeyStore({
    rootDir,
    generateAgeIdentity: async () => ({
      identity: Buffer.from('AGE-SECRET-KEY-1FAKE'),
      recipient: 'age1fake-source-fixture',
    }),
  });
  await keys.initialize();
  setPipelineCryptoRuntimeForTests({
    keys,
    age: {
      encrypt: async value =>
        Buffer.from(`clicksec-fake-age-v1:${value.toString('base64')}`),
      decrypt: async value => {
        const encoded = value.toString('utf8');
        const prefix = 'clicksec-fake-age-v1:';
        if (!encoded.startsWith(prefix))
          throw new Error('FakeConnectionCiphertextInvalid');
        return Buffer.from(encoded.slice(prefix.length), 'base64');
      },
    },
  });
};
