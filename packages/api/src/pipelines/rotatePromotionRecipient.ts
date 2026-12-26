import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import path from 'node:path';

import mongoose from 'mongoose';

import { PIPELINE_KEYSTORE_ROOT } from '@/pipelines/ageCli';
import { withPromotionRotationLock } from '@/pipelines/rotatePromotionSigner';
import {
  destroyPipelineRecipientKey,
  initializeExistingPipelineCryptoRuntime,
  previewPipelineRecipientLifecycle,
  RecipientLifecycleError,
  type RecipientLifecycleGuard,
  type RecipientLifecycleOperation,
  type RecipientLifecyclePreview,
  revokePipelineRecipientKey,
  rotatePipelineRecipientKey,
} from '@/pipelines/secrets';

const fingerprintPattern = /^sha256:[A-Za-z0-9_-]{43}$/;
const idPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const usage = (): never => {
  throw new Error('RecipientCommandUsage');
};

export type RecipientCommandArgs = {
  operation: RecipientLifecycleOperation;
  targetId?: string;
} & ({ apply: false } | { apply: true; guard: RecipientLifecycleGuard });

export const parseRecipientLifecycleArgs = (
  args: readonly string[],
): RecipientCommandArgs => {
  const flags = new Set(['--apply', '--offline']);
  const names = new Set([
    '--operation',
    '--target',
    '--actor',
    '--reason',
    '--expected-active',
    '--expected-active-fingerprint',
    '--expected-target',
    '--expected-target-state',
    '--expected-target-fingerprint',
    '--expected-cohort-digest',
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if ((!flags.has(name) && !names.has(name)) || values.has(name))
      return usage();
    const value = flags.has(name) ? 'true' : args[++index];
    if (value == null || value.startsWith('--')) return usage();
    values.set(name, value);
  }
  const operation = values.get('--operation') ?? 'rotate';
  if (
    operation !== 'rotate' &&
    operation !== 'revoke' &&
    operation !== 'destroy'
  )
    return usage();
  const targetId = values.get('--target');
  if (
    operation === 'rotate'
      ? targetId != null
      : targetId == null || !idPattern.test(targetId)
  )
    return usage();
  const base: { operation: RecipientLifecycleOperation; targetId?: string } = {
    operation,
    ...(targetId == null ? {} : { targetId }),
  };
  if (!values.has('--apply')) {
    if (
      [...values.keys()].some(
        name => name !== '--operation' && name !== '--target',
      )
    )
      return usage();
    return { ...base, apply: false };
  }
  const actor = values.get('--actor');
  const reason = values.get('--reason');
  const expectedActiveId = values.get('--expected-active');
  const expectedActiveFingerprint = values.get('--expected-active-fingerprint');
  const expectedCohortDigest = values.get('--expected-cohort-digest');
  if (
    !values.has('--offline') ||
    actor == null ||
    !/^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/.test(actor) ||
    reason == null ||
    reason.length > 512 ||
    !/^[A-Za-z0-9][A-Za-z0-9 .,_()-]*$/.test(reason) ||
    expectedActiveId == null ||
    !idPattern.test(expectedActiveId) ||
    expectedActiveFingerprint == null ||
    !fingerprintPattern.test(expectedActiveFingerprint) ||
    expectedCohortDigest == null ||
    !fingerprintPattern.test(expectedCohortDigest)
  )
    return usage();
  const expectedTarget = values.get('--expected-target');
  const expectedTargetState = values.get('--expected-target-state');
  const expectedTargetFingerprint = values.get('--expected-target-fingerprint');
  const noTarget = expectedTarget === 'none';
  if (noTarget) {
    if (
      operation !== 'rotate' ||
      expectedTargetState != null ||
      expectedTargetFingerprint != null
    )
      return usage();
  } else if (
    expectedTarget == null ||
    !idPattern.test(expectedTarget) ||
    expectedTargetFingerprint == null ||
    !fingerprintPattern.test(expectedTargetFingerprint) ||
    expectedTargetState !==
      (operation === 'rotate'
        ? 'pending'
        : operation === 'revoke'
          ? 'retired'
          : 'revoked') ||
    (targetId != null && targetId !== expectedTarget)
  )
    return usage();
  return {
    ...base,
    apply: true,
    guard: {
      version: 1,
      offline: true,
      actor,
      reason,
      expectedActiveId,
      expectedActiveFingerprint,
      expectedTargetId: noTarget ? null : expectedTarget!,
      expectedTargetState: noTarget
        ? null
        : (expectedTargetState as 'pending' | 'retired' | 'revoked'),
      expectedTargetFingerprint: noTarget ? null : expectedTargetFingerprint!,
      expectedCohortDigest,
      maxDurationMs: 30000,
    },
  };
};

type RecipientOutcome = 'complete' | 'failed' | 'partial' | 'unknown';

export type RecipientCommandDependencies = {
  rootDir: string;
  uid: number;
  openDatabase(): Promise<{
    preview(
      operation: RecipientLifecycleOperation,
      targetId?: string,
    ): Promise<RecipientLifecyclePreview>;
    apply(
      operation: RecipientLifecycleOperation,
      targetId: string | undefined,
      guard: RecipientLifecycleGuard,
    ): Promise<void>;
    close(): Promise<void>;
  }>;
};

const commandError = (code: string): Error => new Error(code);
const safeCommandCodes = new Set([
  'RecipientCommandUsage',
  'RecipientRootUnavailable',
  'RecipientDatabaseUnavailable',
  'RecipientDatabaseCloseUncertain',
  'RecipientPreviewUnavailable',
  'RecipientPreviewConflict',
  'RecipientJournalUncertain',
  'RecipientOperationFailed',
  'RecipientOperationPartial',
  'RecipientOperationUnknown',
  'RecipientCommandBusy',
  'RecipientLockCleanupUncertain',
]);

const assertOwnedRoot = async (rootDir: string, uid: number): Promise<void> => {
  try {
    if (!path.isAbsolute(rootDir) || rootDir !== path.resolve(rootDir))
      throw commandError('root');
    let ancestor = rootDir;
    while (true) {
      if ((await lstat(ancestor)).isSymbolicLink())
        throw commandError('ancestor');
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const root = await lstat(rootDir);
    const manifest = await lstat(path.join(rootDir, 'manifest.json'));
    if (
      !root.isDirectory() ||
      root.uid !== uid ||
      (root.mode & 0o777) !== 0o700 ||
      !manifest.isFile() ||
      manifest.uid !== uid ||
      manifest.nlink !== 1 ||
      (manifest.mode & 0o777) !== 0o600
    )
      throw commandError('ownership');
  } catch {
    throw commandError('RecipientRootUnavailable');
  }
};

const assertPreview = (
  args: RecipientCommandArgs & { apply: true },
  preview: RecipientLifecyclePreview,
): void => {
  const guard = args.guard;
  if (
    preview.operation !== args.operation ||
    preview.active.id !== guard.expectedActiveId ||
    preview.active.fingerprint !== guard.expectedActiveFingerprint ||
    preview.cohort.digest !== guard.expectedCohortDigest ||
    (preview.target?.id ?? null) !== guard.expectedTargetId ||
    (preview.target?.state ?? null) !== guard.expectedTargetState ||
    (preview.target?.fingerprint ?? null) !== guard.expectedTargetFingerprint
  ) {
    throw commandError('RecipientPreviewConflict');
  }
};

const journalOperation = async (
  rootDir: string,
  args: RecipientCommandArgs & { apply: true },
  apply: () => Promise<void>,
): Promise<{ operationId: string; outcome: 'complete' }> => {
  const operationId = randomUUID();
  const journalPath = path.join(
    rootDir,
    `recipient-lifecycle-${operationId}.jsonl`,
  );
  let journal: FileHandle | undefined;
  let directory: FileHandle | undefined;
  try {
    journal = await open(
      journalPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    directory = await open(
      rootDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    await journal.writeFile(
      `${JSON.stringify({
        version: 1,
        operationId,
        phase: 'intent',
        outcome: 'unknown',
        at: new Date().toISOString(),
        operation: args.operation,
        actor: args.guard.actor,
        reason: args.guard.reason,
        expectedActiveId: args.guard.expectedActiveId,
        expectedActiveFingerprint: args.guard.expectedActiveFingerprint,
        expectedTargetId: args.guard.expectedTargetId,
        expectedTargetState: args.guard.expectedTargetState,
        expectedTargetFingerprint: args.guard.expectedTargetFingerprint,
        expectedCohortDigest: args.guard.expectedCohortDigest,
      })}\n`,
    );
    await journal.sync();
    await directory.sync();
  } catch {
    await journal?.close().catch(() => undefined);
    await directory?.close().catch(() => undefined);
    throw commandError('RecipientJournalUncertain');
  }
  if (journal == null || directory == null)
    throw commandError('RecipientJournalUncertain');
  let outcome: RecipientOutcome = 'complete';
  try {
    await apply();
  } catch (error) {
    outcome =
      error instanceof RecipientLifecycleError ? error.outcome : 'unknown';
  }
  let journalUncertain = false;
  try {
    await journal.writeFile(
      `${JSON.stringify({
        version: 1,
        operationId,
        phase: 'result',
        at: new Date().toISOString(),
        outcome,
      })}\n`,
    );
    await journal.sync();
  } catch {
    journalUncertain = true;
  } finally {
    await journal.close().catch(() => {
      journalUncertain = true;
    });
    await directory.close().catch(() => {
      journalUncertain = true;
    });
  }
  if (journalUncertain) throw commandError('RecipientJournalUncertain');
  if (outcome !== 'complete') {
    throw commandError(
      outcome === 'failed'
        ? 'RecipientOperationFailed'
        : outcome === 'partial'
          ? 'RecipientOperationPartial'
          : 'RecipientOperationUnknown',
    );
  }
  return { operationId, outcome };
};

export const runRecipientLifecycleCommand = async (
  args: RecipientCommandArgs,
  dependencies: RecipientCommandDependencies,
) => {
  await assertOwnedRoot(dependencies.rootDir, dependencies.uid);
  const run = async () => {
    await assertOwnedRoot(dependencies.rootDir, dependencies.uid);
    let database: Awaited<
      ReturnType<RecipientCommandDependencies['openDatabase']>
    >;
    try {
      database = await dependencies.openDatabase();
    } catch {
      throw commandError('RecipientDatabaseUnavailable');
    }
    try {
      const preview = await database
        .preview(args.operation, args.targetId)
        .catch(() => {
          throw commandError('RecipientPreviewUnavailable');
        });
      if (!args.apply) return { mode: 'preview' as const, ...preview };
      assertPreview(args, preview);
      const result = await journalOperation(dependencies.rootDir, args, () =>
        database.apply(args.operation, args.targetId, args.guard),
      );
      return { mode: 'apply' as const, operation: args.operation, ...result };
    } finally {
      await database.close().catch(() => {
        throw commandError('RecipientDatabaseCloseUncertain');
      });
    }
  };
  if (!args.apply) return run();
  try {
    return await withPromotionRotationLock(dependencies.rootDir, run);
  } catch (error) {
    if (error instanceof Error && error.message === 'SignerRotationBusy')
      throw commandError('RecipientCommandBusy');
    if (
      error instanceof Error &&
      error.message === 'SignerRotationLockCleanupFailed'
    )
      throw commandError('RecipientLockCleanupUncertain');
    if (error instanceof Error && safeCommandCodes.has(error.message))
      throw commandError(error.message);
    throw commandError('RecipientOperationUnknown');
  }
};

const main = async (): Promise<void> => {
  const args = parseRecipientLifecycleArgs(process.argv.slice(2));
  const uid = process.getuid?.();
  if (uid == null) throw commandError('RecipientRootUnavailable');
  const result = await runRecipientLifecycleCommand(args, {
    rootDir: PIPELINE_KEYSTORE_ROOT,
    uid,
    openDatabase: async () => {
      // Use the standard configured URI without importing the application DB
      // logger or calling its index-creating startup path. Never echo the URI.
      const uri = process.env.MONGO_URI;
      if (uri == null || uri.length === 0) throw commandError('database');
      await initializeExistingPipelineCryptoRuntime();
      try {
        await mongoose.connect(uri, {
          autoIndex: false,
          autoCreate: false,
          bufferCommands: false,
          maxPoolSize: 1,
          serverSelectionTimeoutMS: 5000,
          connectTimeoutMS: 5000,
          socketTimeoutMS: 5000,
          retryWrites: false,
          retryReads: false,
        });
      } catch {
        await mongoose.disconnect().catch(() => undefined);
        throw commandError('database');
      }
      return {
        preview: previewPipelineRecipientLifecycle,
        apply: async (operation, targetId, guard) => {
          if (operation === 'rotate') return rotatePipelineRecipientKey(guard);
          if (targetId == null) throw commandError('RecipientCommandUsage');
          if (operation === 'revoke')
            return revokePipelineRecipientKey(targetId, guard);
          return destroyPipelineRecipientKey(targetId, guard);
        },
        close: async () => {
          await mongoose.disconnect();
        },
      };
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

if (require.main === module) {
  void main().catch(error => {
    process.stderr.write(
      `${
        error instanceof Error && safeCommandCodes.has(error.message)
          ? error.message
          : 'RecipientOperationUnknown'
      }\n`,
    );
    process.exitCode = 1;
  });
}
