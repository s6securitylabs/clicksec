import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  assertRotationOwner,
  parseRotationArgs,
  rotatePromotionSigner,
  withPromotionRotationLock,
} from '@/pipelines/rotatePromotionSigner';

const testFs = Object.freeze({ readdir });

const newStore = async () => {
  const rootDir = await mkdtemp(
    path.join(tmpdir(), 'clicksec-signer-rotation-'),
  );
  const store = new LocalPipelineKeyStore({
    rootDir,
    generateAgeIdentity: async () => ({
      identity: Buffer.from('AGE-SECRET-KEY-1TEST'),
      recipient: 'age1test-public-recipient',
    }),
  });
  await store.initialize();
  return { store, rootDir };
};

describe('offline promotion signer rotation', () => {
  it('requires the command to run as the keystore owner', () => {
    expect(() => assertRotationOwner(1000, 1000)).not.toThrow();
    expect(() => assertRotationOwner(0, 1000)).toThrow('SignerOwnerMismatch');
    expect(() => assertRotationOwner(undefined, 1000)).toThrow(
      'SignerOwnerMismatch',
    );
  });

  it('requires exact offline confirmation and an expected fingerprint', () => {
    expect(() => parseRotationArgs([])).toThrow();
    expect(() => parseRotationArgs(['--offline'])).toThrow();
    expect(() =>
      parseRotationArgs([
        '--offline',
        '--expected-fingerprint',
        'sha256:invalid',
      ]),
    ).toThrow();
    expect(
      parseRotationArgs([
        '--offline',
        '--expected-fingerprint',
        `sha256:${'A'.repeat(43)}`,
      ]),
    ).toEqual({ expectedFingerprint: `sha256:${'A'.repeat(43)}` });
  });

  it('refuses stale expectations and resumes a staged signer without creating another', async () => {
    const { store, rootDir } = await newStore();
    const original = await store.getActiveSigner();
    expect(
      parseRotationArgs([
        '--offline',
        '--expected-fingerprint',
        original.fingerprint,
      ]),
    ).toEqual({ expectedFingerprint: original.fingerprint });
    await expect(
      rotatePromotionSigner(store, `sha256:${'A'.repeat(43)}`),
    ).rejects.toThrow('SignerFingerprintConflict');
    expect(await store.getPendingSigner()).toBeNull();
    const staged = await store.stageSigner();
    const restarted = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: async () => {
        throw new Error('existing keystore must not generate age identity');
      },
    });
    await restarted.initialize();

    const rotated = await rotatePromotionSigner(
      restarted,
      original.fingerprint,
    );
    expect(rotated).toEqual({
      previous: { id: original.id, fingerprint: original.fingerprint },
      active: { id: staged.id, fingerprint: staged.fingerprint },
    });
    expect((await restarted.getActiveSigner()).id).toBe(staged.id);
    expect(
      (await restarted.listPublicMetadata(new Map())).filter(
        key => key.kind === 'signer',
      ),
    ).toHaveLength(2);
    await expect(
      rotatePromotionSigner(restarted, original.fingerprint),
    ).rejects.toThrow('SignerFingerprintConflict');
  });

  it('excludes a concurrent operator command and removes its lock afterward', async () => {
    const { rootDir } = await newStore();
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const active = new Promise<void>(resolve => {
      entered = resolve;
    });
    const first = withPromotionRotationLock(rootDir, async () => {
      entered();
      await held;
    });
    await active;
    await expect(
      withPromotionRotationLock(rootDir, async () => undefined),
    ).rejects.toThrow('SignerRotationBusy');
    release();
    await first;
    expect(
      (await testFs.readdir(rootDir)).some(name => name.endsWith('.lock')),
    ).toBe(false);
    await expect(
      withPromotionRotationLock(rootDir, async () => 'released'),
    ).resolves.toBe('released');
    await expect(
      withPromotionRotationLock(rootDir, async () => {
        throw new Error('operator probe failed');
      }),
    ).rejects.toThrow('operator probe failed');
    await expect(
      withPromotionRotationLock(rootDir, async () => 'released after failure'),
    ).resolves.toBe('released after failure');
  });
});
