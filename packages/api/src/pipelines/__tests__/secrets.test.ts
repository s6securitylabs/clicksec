import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PipelineSecretModel } from '@/models/pipelineSecret';
import {
  type GeneratedAgeIdentity,
  KeyLifecycleError,
  KeyStillReferencedError,
  LocalPipelineKeyStore,
} from '@/pipelines/keys';
import {
  destroyPipelineRecipientKey,
  revokePipelineRecipientKey,
  setPipelineCryptoRuntimeForTests,
} from '@/pipelines/secrets';

const generator = async (): Promise<GeneratedAgeIdentity> => ({
  identity: Buffer.from('AGE-SECRET-KEY-1-UNIT-TEST'),
  recipient: `age1${'q'.repeat(58)}`,
});

describe('pipeline secret key references', () => {
  it('derives destruction safety from Mongo rather than caller input', async () => {
    const keys = new LocalPipelineKeyStore({
      rootDir: await mkdtemp(path.join(tmpdir(), 'clicksec-secret-refs-')),
      generateAgeIdentity: generator,
    });
    await keys.initialize();
    const retired = await keys.getActiveRecipient();
    const replacement = await keys.stageRecipient();
    await keys.activateRecipient(replacement.id);
    setPipelineCryptoRuntimeForTests({
      age: {
        encrypt: async () => Buffer.alloc(0),
        decrypt: async () => Buffer.alloc(0),
      },
      keys,
    });

    const count = jest.spyOn(PipelineSecretModel, 'countDocuments');
    count.mockResolvedValueOnce(1);
    await expect(
      destroyPipelineRecipientKey(retired.id),
    ).rejects.toBeInstanceOf(KeyStillReferencedError);
    await expect(keys.getKey(retired.id)).resolves.toMatchObject({
      state: 'retired',
    });

    count.mockResolvedValueOnce(0);
    await revokePipelineRecipientKey(retired.id);
    count.mockResolvedValueOnce(0);
    await destroyPipelineRecipientKey(retired.id);
    await expect(keys.getKey(retired.id)).rejects.toBeInstanceOf(
      KeyLifecycleError,
    );
  });
});
