import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  type GeneratedAgeIdentity,
  KeyLifecycleError,
  KeyStillReferencedError,
  LocalPipelineKeyStore,
} from '@/pipelines/keys';

const testFs = Object.freeze({ readFile, readdir, stat, writeFile });

const PRIVATE_CANARY = 'AGE-SECRET-KEY-1TEST-PRIVATE-CANARY';
const RECIPIENT = 'age1test-public-recipient';
const NOW = new Date('2026-08-29T21:00:00.000Z');

const makeRoot = () => mkdtemp(path.join(tmpdir(), 'clicksec-keys-test-'));

const identityGenerator = () => {
  let generation = 0;
  return jest.fn<Promise<GeneratedAgeIdentity>, []>(async () => {
    generation += 1;
    return {
      identity: Buffer.from(`${PRIVATE_CANARY}-${generation}`, 'utf8'),
      recipient: `${RECIPIENT}-${generation}`,
    };
  });
};

describe('local pipeline key store', () => {
  it('creates separate recipient and signer identities with atomic private modes', async () => {
    const rootDir = await makeRoot();
    const generateAgeIdentity = identityGenerator();
    const store = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity,
      now: () => NOW,
    });

    await store.initialize();

    expect(generateAgeIdentity).toHaveBeenCalledTimes(1);
    expect((await testFs.stat(rootDir)).mode & 0o777).toBe(0o700);
    const metadata = await store.listPublicMetadata(new Map());
    expect(metadata).toHaveLength(2);
    expect(metadata.map(key => key.kind).sort()).toEqual([
      'recipient',
      'signer',
    ]);
    expect(metadata.every(key => key.state === 'active')).toBe(true);
    expect(new Set(metadata.map(key => key.fingerprint)).size).toBe(2);
    expect(JSON.stringify(metadata)).not.toContain(PRIVATE_CANARY);

    const privateFiles = (await testFs.readdir(rootDir, { recursive: true }))
      .map(entry => path.join(rootDir, entry))
      .filter(
        entry => entry.endsWith('.key') || entry.endsWith('manifest.json'),
      );
    const privateModes = await Promise.all(
      privateFiles.map(async file => {
        return (await testFs.stat(file)).mode & 0o777;
      }),
    );
    expect(privateModes.every(mode => mode === 0o600)).toBe(true);
    expect(
      privateFiles.some(file => path.basename(file).includes('.tmp')),
    ).toBe(false);
  });

  it('reuses the same public identities after a restart', async () => {
    const rootDir = await makeRoot();
    const generateAgeIdentity = identityGenerator();
    const first = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity,
      now: () => NOW,
    });
    await first.initialize();
    const before = await first.listPublicMetadata(new Map());

    const restarted = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity,
      now: () => new Date('2026-08-30T00:00:00.000Z'),
    });
    await restarted.initialize();

    expect(await restarted.listPublicMetadata(new Map())).toEqual(before);
    expect(generateAgeIdentity).toHaveBeenCalledTimes(1);
  });

  it('stages and activates recipient rotation before retiring the old key', async () => {
    const rootDir = await makeRoot();
    const store = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: identityGenerator(),
      now: () => NOW,
    });
    await store.initialize();
    const oldKey = await store.getActiveRecipient();

    const pending = await store.stageRecipient();
    expect((await store.getKey(pending.id)).state).toBe('pending');
    expect((await store.getActiveRecipient()).id).toBe(oldKey.id);

    await store.activateRecipient(pending.id);
    expect((await store.getActiveRecipient()).id).toBe(pending.id);
    expect((await store.getKey(oldKey.id)).state).toBe('retired');
  });

  it('stages and activates a signer while retaining a verifiable old public key', async () => {
    const rootDir = await makeRoot();
    const options = {
      rootDir,
      generateAgeIdentity: identityGenerator(),
      now: () => NOW,
    };
    const store = new LocalPipelineKeyStore(options);
    await store.initialize();
    const oldKey = await store.getActiveSigner();
    const oldPublic = createPublicKey({
      key: await testFs.readFile(oldKey.publicPath),
      format: 'der',
      type: 'spki',
    });
    const message = Buffer.from('clicksec signer rotation proof');
    const oldSignature = await store.signWithActiveSigner(oldKey.id, message);

    const pending = await store.stageSigner();
    expect((await store.getPendingSigner())?.id).toBe(pending.id);
    expect((await store.getActiveSigner()).id).toBe(oldKey.id);
    await expect(store.stageSigner()).rejects.toBeInstanceOf(KeyLifecycleError);
    await expect(store.activateSigner(oldKey.id)).rejects.toBeInstanceOf(
      KeyLifecycleError,
    );
    await store.activateSigner(pending.id);
    expect((await store.getActiveSigner()).id).toBe(pending.id);
    expect((await store.getKey(oldKey.id)).state).toBe('retired');
    expect((await store.getKey(oldKey.id)).retiredAt).toBe(NOW.toISOString());
    expect(await store.getPendingSigner()).toBeNull();
    await expect(
      store.signWithActiveSigner(oldKey.id, message),
    ).rejects.toBeInstanceOf(KeyLifecycleError);

    const newSignature = await store.signWithActiveSigner(pending.id, message);
    const newPublic = createPublicKey({
      key: await testFs.readFile(pending.publicPath),
      format: 'der',
      type: 'spki',
    });
    expect(verify(null, message, oldPublic, oldSignature)).toBe(true);
    expect(verify(null, message, newPublic, newSignature)).toBe(true);
    expect(verify(null, message, oldPublic, newSignature)).toBe(false);

    const restarted = new LocalPipelineKeyStore(options);
    await restarted.initialize();
    expect((await restarted.getActiveSigner()).id).toBe(pending.id);
    expect((await restarted.getKey(oldKey.id)).state).toBe('retired');
    expect((await restarted.getActiveRecipient()).kind).toBe('recipient');
  });

  it('refuses to destroy a key while encrypted records still reference it', async () => {
    const rootDir = await makeRoot();
    const store = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: identityGenerator(),
      now: () => NOW,
    });
    await store.initialize();
    const active = await store.getActiveRecipient();

    await expect(store.destroyRecipient(active.id, 1)).rejects.toBeInstanceOf(
      KeyStillReferencedError,
    );
    expect(await testFs.readFile(active.privatePath)).toHaveLength(
      Buffer.byteLength(`${PRIVATE_CANARY}-1`),
    );
  });

  it('keeps the old signer active when a staged key pair is corrupted', async () => {
    const rootDir = await makeRoot();
    const store = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: identityGenerator(),
    });
    await store.initialize();
    const old = await store.getActiveSigner();
    const pending = await store.stageSigner();
    await testFs.writeFile(pending.publicPath, Buffer.from('bad public key'));

    await expect(store.activateSigner(pending.id)).rejects.toBeInstanceOf(
      KeyLifecycleError,
    );
    expect((await store.getActiveSigner()).id).toBe(old.id);
    expect((await store.getKey(pending.id)).state).toBe('pending');
    const restarted = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: identityGenerator(),
    });
    await restarted.initialize();
    expect((await restarted.getActiveSigner()).id).toBe(old.id);
    expect((await restarted.getKey(pending.id)).state).toBe('pending');
  });

  it('requires zero references, explicit revocation, then destruction', async () => {
    const rootDir = await makeRoot();
    const store = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: identityGenerator(),
      now: () => NOW,
    });
    await store.initialize();
    const retired = await store.getActiveRecipient();
    const replacement = await store.stageRecipient();
    await store.activateRecipient(replacement.id);

    await expect(store.revokeRecipient(retired.id, 1)).rejects.toBeInstanceOf(
      KeyStillReferencedError,
    );
    await expect(store.destroyRecipient(retired.id, 0)).rejects.toThrow();
    await store.revokeRecipient(retired.id, 0);
    expect(await store.getKey(retired.id)).toMatchObject({
      state: 'revoked',
      revokedAt: NOW.toISOString(),
    });
    await store.destroyRecipient(retired.id, 0);
    await expect(store.getKey(retired.id)).rejects.toThrow();
  });
});
