import { createHash } from 'node:crypto';

import mongoose from 'mongoose';
import { z } from 'zod';

import { FixedAgeCli, PIPELINE_KEYSTORE_ROOT } from '@/pipelines/ageCli';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import { setSecretMemoryBoundaryForTests } from '@/pipelines/secretMemoryBoundary';
import type { SecretMemoryOperations } from '@/pipelines/secretMemoryProtocol';
import {
  changeSecretKey,
  countSecretsUnderKey,
  findSecretUnderOtherKey,
  listSecretSizes,
  readSecretAgain,
} from '@/storage/pipelineSecrets/allTeams';
import { getCounter, withSpan } from '@/utils/instrumentation';

type AgeCrypto = Pick<FixedAgeCli, 'decrypt' | 'encrypt'> &
  Partial<Pick<FixedAgeCli, 'encryptToRecipient'>>;

export type PipelineCryptoRuntime = {
  age: AgeCrypto;
  keys: LocalPipelineKeyStore;
  secretMemory?: SecretMemoryOperations;
};

let runtime: PipelineCryptoRuntime | undefined;
let mutationTail: Promise<void> = Promise.resolve();

const rotationCounter = getCounter('hyperdx.pipeline_secrets.rotations', {
  description: 'Count of pipeline recipient-key rotation outcomes.',
});

export const setPipelineCryptoRuntimeForTests = (
  next: PipelineCryptoRuntime,
): void => {
  runtime = next;
  if (next.secretMemory != null) {
    setSecretMemoryBoundaryForTests(next.secretMemory);
  }
};

export const initializePipelineCryptoRuntime = async (
  options: { disabled?: boolean } = {},
): Promise<void> => {
  if (runtime != null) return;
  if (options.disabled === true) return;
  const age = new FixedAgeCli();
  const keys = new LocalPipelineKeyStore({
    rootDir: PIPELINE_KEYSTORE_ROOT,
    generateAgeIdentity: () => age.generateIdentity(),
  });
  await keys.initialize();
  runtime = { age, keys };
};

export const initializeExistingPipelineCryptoRuntime =
  async (): Promise<void> => {
    if (runtime != null) {
      await runtime.keys.loadExistingReadOnly();
      return;
    }
    const age = new FixedAgeCli();
    const keys = new LocalPipelineKeyStore({
      rootDir: PIPELINE_KEYSTORE_ROOT,
      generateAgeIdentity: () => age.generateIdentity(),
    });
    await keys.loadExistingReadOnly();
    runtime = { age, keys };
  };

export const getPipelineCryptoRuntime = (): PipelineCryptoRuntime => {
  if (runtime == null) throw new Error('PipelineCryptoUnavailable');
  return runtime;
};

export const withPipelineSecretMutation = async <T>(
  operation: () => Promise<T>,
): Promise<T> => {
  let release: () => void = () => undefined;
  const prior = mutationTail;
  mutationTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await prior;
  try {
    return await operation();
  } finally {
    release();
  }
};

export const rotatePipelineRecipientKey = async (
  guard?: RecipientLifecycleGuard,
): Promise<void> =>
  withPipelineSecretMutation(() =>
    withSpan('pipeline_secrets.rotate_recipient', async span => {
      if (guard !== undefined) {
        await applyGuardedRecipientLifecycle('rotate', undefined, guard);
        return;
      }
      const { age, keys } = getPipelineCryptoRuntime();
      const oldKey = await keys.getActiveRecipient();
      const pending =
        (await keys.getPendingRecipient()) ?? (await keys.stageRecipient());
      let rewrapped = 0;
      try {
        while (true) {
          const secret = await findSecretUnderOtherKey(pending.id);
          if (!secret) break;
          const sourceKey = await keys.getKey(secret.keyId);
          const plaintext = await age.decrypt(
            secret.ciphertext,
            sourceKey.privatePath,
          );
          try {
            const ciphertext = await age.encrypt(plaintext, pending.publicPath);
            if (
              await changeSecretKey(secret, { ciphertext, keyId: pending.id })
            )
              rewrapped += 1;
          } finally {
            plaintext.fill(0);
          }
        }
        await keys.activateRecipient(pending.id);
        span.setAttributes({
          'pipeline_secrets.rewrapped_count': rewrapped,
          'pipeline_secrets.old_key_fingerprint': oldKey.fingerprint,
          'pipeline_secrets.new_key_fingerprint': pending.fingerprint,
        });
        rotationCounter.add(1, { outcome: 'success' });
      } catch (error) {
        rotationCounter.add(1, { outcome: 'failure' });
        throw error;
      }
    }),
  );

export const destroyPipelineRecipientKey = async (
  id: string,
  guard?: RecipientLifecycleGuard,
): Promise<void> =>
  withPipelineSecretMutation(async () => {
    if (guard !== undefined) {
      await applyGuardedRecipientLifecycle('destroy', id, guard);
      return;
    }
    const referenceCount = await countSecretsUnderKey(id);
    await getPipelineCryptoRuntime().keys.destroyRecipient(id, referenceCount);
  });

export const revokePipelineRecipientKey = async (
  id: string,
  guard?: RecipientLifecycleGuard,
): Promise<void> =>
  withPipelineSecretMutation(async () => {
    if (guard !== undefined) {
      await applyGuardedRecipientLifecycle('revoke', id, guard);
      return;
    }
    const referenceCount = await countSecretsUnderKey(id);
    await getPipelineCryptoRuntime().keys.revokeRecipient(id, referenceCount);
  });

export const isValidSecretId = (id: string): boolean =>
  mongoose.Types.ObjectId.isValid(id);

export type RecipientLifecycleOperation = 'rotate' | 'revoke' | 'destroy';
type RecipientTargetState = 'pending' | 'retired' | 'revoked';
type RecipientIdentity = {
  id: string;
  fingerprint: string;
  state: 'active' | RecipientTargetState;
};

export type RecipientLifecyclePreview = {
  operation: RecipientLifecycleOperation;
  active: RecipientIdentity & { state: 'active' };
  target: (RecipientIdentity & { state: RecipientTargetState }) | null;
  cohort: { digest: string; count: number; ciphertextBytes: number };
};

const DigestSchema = z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/);
const RecipientLifecycleGuardSchema = z
  .object({
    version: z.literal(1),
    offline: z.literal(true),
    actor: z.string().trim().min(1).max(128),
    reason: z.string().trim().min(1).max(512),
    expectedActiveId: z.string().uuid(),
    expectedActiveFingerprint: DigestSchema,
    expectedTargetId: z.string().uuid().nullable(),
    expectedTargetState: z.enum(['pending', 'retired', 'revoked']).nullable(),
    expectedTargetFingerprint: DigestSchema.nullable(),
    expectedCohortDigest: DigestSchema,
    maxDurationMs: z.number().int().min(1).max(30000),
  })
  .strict()
  .refine(
    guard =>
      (guard.expectedTargetId === null &&
        guard.expectedTargetState === null &&
        guard.expectedTargetFingerprint === null) ||
      (guard.expectedTargetId !== null &&
        guard.expectedTargetState !== null &&
        guard.expectedTargetFingerprint !== null),
  );

export type RecipientLifecycleGuard = z.infer<
  typeof RecipientLifecycleGuardSchema
>;

type RecipientLifecycleCode =
  | 'RecipientGuardInvalid'
  | 'RecipientActiveIdentityConflict'
  | 'RecipientActiveFingerprintConflict'
  | 'RecipientTargetConflict'
  | 'RecipientCohortConflict'
  | 'RecipientCohortLimit'
  | 'RecipientDeadlineExceeded'
  | 'RecipientCASConflict'
  | 'RecipientStillReferenced'
  | 'RecipientMaterialConflict'
  | 'RecipientLifecycleUnavailable';

export class RecipientLifecycleError extends Error {
  constructor(
    readonly code: RecipientLifecycleCode,
    readonly outcome: 'failed' | 'partial' | 'unknown' = 'failed',
  ) {
    super(code);
    this.name = 'RecipientLifecycleError';
  }
}

const MAX_RECIPIENT_SECRETS = 1024;
const MAX_RECIPIENT_SECRET_BYTES = 512 * 1024;
const MAX_RECIPIENT_COHORT_BYTES = 8 * 1024 * 1024;

const ObjectIdTextSchema = z.preprocess(
  value =>
    value instanceof mongoose.Types.ObjectId ? value.toHexString() : value,
  z.string().regex(/^[a-f0-9]{24}$/),
);
const SecretMetadataSchema = z.object({
  _id: ObjectIdTextSchema,
  team: ObjectIdTextSchema,
  name: z.string().min(1).max(128),
  keyId: z.string().uuid(),
  version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  ciphertextBytes: z.number().int().min(0).max(MAX_RECIPIENT_SECRET_BYTES),
});
type SecretMetadata = z.infer<typeof SecretMetadataSchema>;

const createDeadline = (durationMs: number) => {
  const end = process.hrtime.bigint() + BigInt(durationMs) * 1000000n;
  return () => {
    const remaining = end - process.hrtime.bigint();
    if (remaining <= 0n) {
      throw new RecipientLifecycleError('RecipientDeadlineExceeded');
    }
    return Math.max(1, Math.ceil(Number(remaining) / 1000000));
  };
};

const cohortSummary = (rows: SecretMetadata[]) => {
  const ciphertextBytes = rows.reduce(
    (sum, row) => sum + row.ciphertextBytes,
    0,
  );
  if (
    rows.length > MAX_RECIPIENT_SECRETS ||
    ciphertextBytes > MAX_RECIPIENT_COHORT_BYTES ||
    new Set(rows.map(row => row._id)).size !== rows.length
  ) {
    throw new RecipientLifecycleError('RecipientCohortLimit');
  }
  return {
    count: rows.length,
    ciphertextBytes,
    digest: `sha256:${createHash('sha256')
      .update(JSON.stringify(rows))
      .digest('base64url')}`,
  };
};

const readRecipientCohort = async (
  remaining: () => number,
): Promise<SecretMetadata[]> => {
  const raw = await listSecretSizes(MAX_RECIPIENT_SECRETS + 1, remaining());
  remaining();
  const parsed = z.array(SecretMetadataSchema).safeParse(raw);
  if (!parsed.success) {
    throw new RecipientLifecycleError('RecipientCohortLimit');
  }
  const rows = parsed.data.sort((a, b) => a._id.localeCompare(b._id));
  cohortSummary(rows);
  return rows;
};

const readRecipientSelection = async (
  operation: RecipientLifecycleOperation,
  targetId: string | undefined,
  remaining: () => number,
): Promise<Omit<RecipientLifecyclePreview, 'cohort'>> => {
  if (
    !['rotate', 'revoke', 'destroy'].includes(operation) ||
    (operation === 'rotate'
      ? targetId !== undefined
      : !z.string().uuid().safeParse(targetId).success)
  ) {
    throw new RecipientLifecycleError('RecipientGuardInvalid');
  }
  const { keys } = getPipelineCryptoRuntime();
  await keys.loadExistingReadOnly();
  remaining();
  const active = await keys.getActiveRecipient();
  const activeFingerprint = await keys.readRecipientPublicFingerprint(
    active.id,
  );
  remaining();
  const target =
    operation === 'rotate'
      ? await keys.getPendingRecipient()
      : await keys.getKey(targetId ?? '');
  const targetState =
    operation === 'rotate'
      ? 'pending'
      : operation === 'revoke'
        ? 'retired'
        : 'revoked';
  if (
    target !== null &&
    (target.kind !== 'recipient' || target.state !== targetState)
  ) {
    throw new RecipientLifecycleError('RecipientTargetConflict');
  }
  const publicTarget: RecipientLifecyclePreview['target'] =
    target === null
      ? null
      : {
          id: target.id,
          fingerprint: await keys.readRecipientPublicFingerprint(target.id),
          state: targetState,
        };
  remaining();
  return {
    operation,
    active: { id: active.id, fingerprint: activeFingerprint, state: 'active' },
    target: publicTarget,
  };
};

export const previewPipelineRecipientLifecycle = async (
  operation: RecipientLifecycleOperation,
  targetId?: string,
): Promise<RecipientLifecyclePreview> => {
  try {
    const remaining = createDeadline(30000);
    const selection = await readRecipientSelection(
      operation,
      targetId,
      remaining,
    );
    const cohort = cohortSummary(await readRecipientCohort(remaining));
    return { ...selection, cohort };
  } catch (error) {
    if (error instanceof RecipientLifecycleError) throw error;
    throw new RecipientLifecycleError(
      'RecipientLifecycleUnavailable',
      'unknown',
    );
  }
};

const assertRecipientSelection = (
  selection: Omit<RecipientLifecyclePreview, 'cohort'>,
  guard: RecipientLifecycleGuard,
) => {
  if (selection.active.id !== guard.expectedActiveId) {
    throw new RecipientLifecycleError('RecipientActiveIdentityConflict');
  }
  if (selection.active.fingerprint !== guard.expectedActiveFingerprint) {
    throw new RecipientLifecycleError('RecipientActiveFingerprintConflict');
  }
  if (
    (selection.target?.id ?? null) !== guard.expectedTargetId ||
    (selection.target?.state ?? null) !== guard.expectedTargetState ||
    (selection.target?.fingerprint ?? null) !== guard.expectedTargetFingerprint
  ) {
    throw new RecipientLifecycleError('RecipientTargetConflict');
  }
};

const applyGuardedRecipientLifecycle = async (
  operation: RecipientLifecycleOperation,
  targetId: string | undefined,
  input: RecipientLifecycleGuard,
): Promise<void> => {
  let acknowledgedEffects = false;
  try {
    const parsed = RecipientLifecycleGuardSchema.safeParse(input);
    if (!parsed.success)
      throw new RecipientLifecycleError('RecipientGuardInvalid');
    const guard = parsed.data;
    const remaining = createDeadline(guard.maxDurationMs);
    const selection = await readRecipientSelection(
      operation,
      targetId,
      remaining,
    );
    assertRecipientSelection(selection, guard);
    const rows = await readRecipientCohort(remaining);
    if (cohortSummary(rows).digest !== guard.expectedCohortDigest) {
      throw new RecipientLifecycleError('RecipientCohortConflict');
    }
    const { keys, age } = getPipelineCryptoRuntime();
    if (operation !== 'rotate') {
      const target = selection.target;
      if (target === null)
        throw new RecipientLifecycleError('RecipientTargetConflict');
      if (rows.some(row => row.keyId === target.id)) {
        throw new RecipientLifecycleError('RecipientStillReferenced');
      }
      assertRecipientSelection(
        await readRecipientSelection(operation, targetId, remaining),
        guard,
      );
      if (
        cohortSummary(await readRecipientCohort(remaining)).digest !==
        guard.expectedCohortDigest
      ) {
        throw new RecipientLifecycleError('RecipientCohortConflict');
      }
      remaining();
      if (operation === 'revoke') await keys.revokeRecipient(target.id, 0);
      else await keys.destroyRecipient(target.id, 0);
      acknowledgedEffects = true;
      remaining();
      return;
    }

    // Resolve every source before staging; a referenced revoked/foreign key
    // cannot be made safe by creating a replacement recipient.
    const sourceFingerprints = new Map<string, string>();
    for (const row of rows) {
      if (
        row.keyId !== selection.target?.id &&
        row.version === Number.MAX_SAFE_INTEGER
      ) {
        throw new RecipientLifecycleError('RecipientCohortLimit');
      }
      const key = await keys.getKey(row.keyId);
      if (key.kind !== 'recipient' || key.state === 'revoked') {
        throw new RecipientLifecycleError('RecipientMaterialConflict');
      }
      sourceFingerprints.set(
        key.id,
        await keys.readRecipientPublicFingerprint(key.id),
      );
      remaining();
    }
    const pending =
      selection.target === null
        ? await keys.stageRecipient()
        : await keys.getKey(selection.target.id);
    if (selection.target === null) acknowledgedEffects = true;
    remaining();
    const pendingFingerprint = await keys.readRecipientPublicFingerprint(
      pending.id,
    );
    const expected = rows.map(row => ({ ...row }));
    for (const row of expected) {
      if (row.keyId === pending.id) continue;
      const source = await keys.getKey(row.keyId);
      if (
        (await keys.readRecipientPublicFingerprint(source.id)) !==
          sourceFingerprints.get(source.id) ||
        (await keys.readRecipientPublicFingerprint(pending.id)) !==
          pendingFingerprint
      ) {
        throw new RecipientLifecycleError('RecipientMaterialConflict');
      }
      const secret = await readSecretAgain(
        { ...row, id: row._id },
        remaining(),
      );
      remaining();
      if (
        secret === null ||
        !Buffer.isBuffer(secret.ciphertext) ||
        secret.ciphertext.byteLength !== row.ciphertextBytes
      ) {
        throw new RecipientLifecycleError('RecipientCASConflict');
      }
      const plaintext = await age.decrypt(
        secret.ciphertext,
        source.privatePath,
      );
      let ciphertext: Buffer | undefined;
      try {
        remaining();
        if (plaintext.byteLength > MAX_RECIPIENT_SECRET_BYTES) {
          throw new RecipientLifecycleError('RecipientCohortLimit');
        }
        ciphertext = await age.encrypt(plaintext, pending.publicPath);
        remaining();
        if (ciphertext.byteLength > MAX_RECIPIENT_SECRET_BYTES) {
          throw new RecipientLifecycleError('RecipientCohortLimit');
        }
        if (
          (await keys.readRecipientPublicFingerprint(source.id)) !==
            sourceFingerprints.get(source.id) ||
          (await keys.readRecipientPublicFingerprint(pending.id)) !==
            pendingFingerprint
        ) {
          throw new RecipientLifecycleError('RecipientMaterialConflict');
        }
        const next = {
          ...row,
          keyId: pending.id,
          version: row.version + 1,
          ciphertextBytes: ciphertext.byteLength,
        };
        cohortSummary(
          expected.map(value => (value._id === row._id ? next : value)),
        );
        const changed = await changeSecretKey(
          { ...row, id: row._id },
          { ciphertext, keyId: pending.id },
          remaining(),
        );
        if (!changed) throw new RecipientLifecycleError('RecipientCASConflict');
        acknowledgedEffects = true;
        Object.assign(row, next);
        remaining();
      } finally {
        plaintext.fill(0);
        ciphertext?.fill(0);
        secret.ciphertext.fill(0);
      }
    }
    // A resumed pending identity must still be able to decrypt what its public
    // recipient encrypts before it can become the active key.
    const challenge = Buffer.from('clicksec recipient activation');
    let challengeCiphertext: Buffer | undefined;
    let response: Buffer | undefined;
    try {
      challengeCiphertext = await age.encrypt(challenge, pending.publicPath);
      remaining();
      response = await age.decrypt(challengeCiphertext, pending.privatePath);
      remaining();
      if (!response.equals(challenge)) {
        throw new RecipientLifecycleError('RecipientMaterialConflict');
      }
    } finally {
      challenge.fill(0);
      challengeCiphertext?.fill(0);
      response?.fill(0);
    }
    const finalGuard = {
      ...guard,
      expectedTargetId: pending.id,
      expectedTargetState: 'pending' as const,
      expectedTargetFingerprint: pendingFingerprint,
    };
    assertRecipientSelection(
      await readRecipientSelection('rotate', undefined, remaining),
      finalGuard,
    );
    const finalRows = await readRecipientCohort(remaining);
    if (cohortSummary(finalRows).digest !== cohortSummary(expected).digest) {
      throw new RecipientLifecycleError('RecipientCohortConflict');
    }
    remaining();
    await keys.activateRecipient(pending.id);
    acknowledgedEffects = true;
    remaining();
  } catch (error) {
    if (error instanceof RecipientLifecycleError) {
      throw new RecipientLifecycleError(
        error.code,
        acknowledgedEffects ? 'partial' : error.outcome,
      );
    }
    throw new RecipientLifecycleError(
      'RecipientLifecycleUnavailable',
      'unknown',
    );
  }
};
