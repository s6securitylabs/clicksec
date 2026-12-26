import { lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';

import { FixedAgeCli, PIPELINE_KEYSTORE_ROOT } from '@/pipelines/ageCli';
import { LocalPipelineKeyStore } from '@/pipelines/keys';

const FingerprintPattern = /^sha256:[A-Za-z0-9_-]{43}$/;
// The only inspected file is the manifest under the fixed deployment keystore.
const rotationFs = Object.freeze({ lstat, open, unlink });

export const assertRotationOwner = (
  processUid: number | undefined,
  manifestUid: number,
): void => {
  if (processUid == null || processUid !== manifestUid) {
    throw new Error('SignerOwnerMismatch');
  }
};

export const withPromotionRotationLock = async <T>(
  rootDir: string,
  operation: () => Promise<T>,
): Promise<T> => {
  const lockPath = path.join(rootDir, 'promotion-signer-rotation.lock');
  let lock;
  try {
    lock = await rotationFs.open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EEXIST'
    ) {
      throw new Error('SignerRotationBusy');
    }
    throw error;
  }
  let acquired;
  let result: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    acquired = await lock.stat();
    await lock.writeFile(
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    );
    await lock.sync();
    result = { ok: true, value: await operation() };
  } catch (error) {
    result = { ok: false, error };
  }
  let uncertain = false;
  try {
    const current = await rotationFs.lstat(lockPath);
    if (
      acquired == null ||
      !current.isFile() ||
      current.dev !== acquired.dev ||
      current.ino !== acquired.ino ||
      current.uid !== acquired.uid ||
      current.nlink !== 1
    ) {
      uncertain = true;
    } else {
      await rotationFs.unlink(lockPath);
    }
  } catch {
    uncertain = true;
  }
  await lock.close().catch(() => {
    uncertain = true;
  });
  if (uncertain) throw new Error('SignerRotationLockCleanupFailed');
  if (!result.ok) throw result.error;
  return result.value;
};

export const parseRotationArgs = (
  args: readonly string[],
): { expectedFingerprint: string } => {
  if (
    args.length !== 3 ||
    args[0] !== '--offline' ||
    args[1] !== '--expected-fingerprint' ||
    !FingerprintPattern.test(args[2])
  ) {
    throw new Error(
      'Usage: rotatePromotionSigner --offline --expected-fingerprint sha256:<active-fingerprint>',
    );
  }
  return { expectedFingerprint: args[2] };
};

export const rotatePromotionSigner = async (
  keys: LocalPipelineKeyStore,
  expectedFingerprint: string,
) => {
  const previous = await keys.getActiveSigner();
  if (previous.fingerprint !== expectedFingerprint) {
    throw new Error('SignerFingerprintConflict');
  }
  const pending = (await keys.getPendingSigner()) ?? (await keys.stageSigner());
  await keys.activateSigner(pending.id);
  return {
    previous: { id: previous.id, fingerprint: previous.fingerprint },
    active: { id: pending.id, fingerprint: pending.fingerprint },
  };
};

const main = async (): Promise<void> => {
  const { expectedFingerprint } = parseRotationArgs(process.argv.slice(2));
  const rotated = await withPromotionRotationLock(
    PIPELINE_KEYSTORE_ROOT,
    async () => {
      const manifest = await rotationFs.lstat(
        path.join(PIPELINE_KEYSTORE_ROOT, 'manifest.json'),
      );
      if (!manifest.isFile()) throw new Error('SignerManifestUnavailable');
      assertRotationOwner(process.getuid?.(), manifest.uid);
      const age = new FixedAgeCli();
      const keys = new LocalPipelineKeyStore({
        rootDir: PIPELINE_KEYSTORE_ROOT,
        generateAgeIdentity: () => age.generateIdentity(),
      });
      await keys.initialize();
      return rotatePromotionSigner(keys, expectedFingerprint);
    },
  );
  process.stdout.write(`${JSON.stringify(rotated)}\n`);
};

if (require.main === module) {
  void main().catch(error => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'SignerRotationFailed'}\n`,
    );
    process.exitCode = 1;
  });
}
