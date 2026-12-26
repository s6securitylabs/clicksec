import {
  chmod,
  lstat,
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

import {
  parseRecipientLifecycleArgs,
  type RecipientCommandDependencies,
  runRecipientLifecycleCommand,
} from '@/pipelines/rotatePromotionRecipient';
import { withPromotionRotationLock } from '@/pipelines/rotatePromotionSigner';
import {
  RecipientLifecycleError,
  type RecipientLifecyclePreview,
} from '@/pipelines/secrets';

jest.retryTimes(0);

const activeId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const activeFingerprint = `sha256:${'A'.repeat(43)}`;
const targetFingerprint = `sha256:${'B'.repeat(43)}`;
const digest = `sha256:${'C'.repeat(43)}`;
const applyArgs = [
  '--apply',
  '--offline',
  '--actor',
  'operator@example.test',
  '--reason',
  'scheduled recipient rotation',
  '--expected-active',
  activeId,
  '--expected-active-fingerprint',
  activeFingerprint,
  '--expected-target',
  'none',
  '--expected-cohort-digest',
  digest,
];

describe('offline promotion recipient command', () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(root => rm(root, { recursive: true, force: true })),
    );
  });

  const fixture = async () => {
    const rootDir = await mkdtemp(
      path.join(tmpdir(), 'clicksec-recipient-command-'),
    );
    roots.push(rootDir);
    await writeFile(path.join(rootDir, 'manifest.json'), '{"version":1}\n', {
      mode: 0o600,
    });
    const preview: RecipientLifecyclePreview = {
      operation: 'rotate',
      active: { id: activeId, fingerprint: activeFingerprint, state: 'active' },
      target: null,
      cohort: { digest, count: 2, ciphertextBytes: 128 },
    };
    const calls: string[] = [];
    const apply = jest.fn(async () => {
      calls.push('apply');
      const journalName = (await readdir(rootDir)).find(name =>
        name.endsWith('.jsonl'),
      );
      expect(journalName).toBeDefined();
      const intent = JSON.parse(
        (await readFile(path.join(rootDir, journalName!), 'utf8')).trim(),
      );
      expect(intent).toMatchObject({
        phase: 'intent',
        outcome: 'unknown',
        actor: 'operator@example.test',
      });
    });
    const close = jest.fn(async () => {
      calls.push('close');
    });
    const openDatabase = jest.fn(async () => {
      calls.push('open');
      return { preview: jest.fn(async () => preview), apply, close };
    });
    const dependencies: RecipientCommandDependencies = {
      rootDir,
      uid: process.getuid!(),
      openDatabase,
    };
    return {
      rootDir,
      preview,
      calls,
      apply,
      close,
      openDatabase,
      dependencies,
    };
  };

  it('defaults to read-only rotation preview and requires a target for retirement', () => {
    expect(parseRecipientLifecycleArgs([])).toEqual({
      operation: 'rotate',
      apply: false,
    });
    expect(() =>
      parseRecipientLifecycleArgs(['--operation', 'revoke']),
    ).toThrow('RecipientCommandUsage');
    expect(
      parseRecipientLifecycleArgs([
        '--operation',
        'destroy',
        '--target',
        targetId,
      ]),
    ).toEqual({ operation: 'destroy', targetId, apply: false });
  });

  it.each(
    [
      ['--offline'],
      ['--apply'],
      ['--operation', 'other'],
      ['--unknown'],
      ['--operation', 'rotate', '--operation', 'rotate'],
      ['--target', targetId],
      [...applyArgs, '--offline'],
      [...applyArgs, '--expected-target-state', 'pending'],
      [...applyArgs, '--expected-target-fingerprint', targetFingerprint],
      applyArgs.map(value =>
        value === activeFingerprint ? 'sha256:invalid' : value,
      ),
      applyArgs.map(value =>
        value === 'operator@example.test' ? 'bad\nactor' : value,
      ),
      applyArgs.map(value =>
        value === 'scheduled recipient rotation'
          ? 'mongodb://credential@host'
          : value,
      ),
    ].map(args => [args]),
  )('refuses incomplete, duplicate, unknown or unsafe arguments: %j', args => {
    expect(() => parseRecipientLifecycleArgs(args)).toThrow(
      'RecipientCommandUsage',
    );
  });

  it('binds application to exact active, pending and cohort identities', () => {
    const args = applyArgs.map(value => (value === 'none' ? targetId : value));
    args.push(
      '--expected-target-state',
      'pending',
      '--expected-target-fingerprint',
      targetFingerprint,
    );
    expect(parseRecipientLifecycleArgs(args)).toMatchObject({
      apply: true,
      guard: {
        version: 1,
        offline: true,
        expectedActiveId: activeId,
        expectedActiveFingerprint: activeFingerprint,
        expectedTargetId: targetId,
        expectedTargetState: 'pending',
        expectedTargetFingerprint: targetFingerprint,
        expectedCohortDigest: digest,
        maxDurationMs: 30000,
      },
    });
  });

  it('preview reads the existing root without creating lock, journal or applying changes', async () => {
    const f = await fixture();
    const before = await readdir(f.rootDir);
    expect(
      await runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs([]),
        f.dependencies,
      ),
    ).toEqual({ mode: 'preview', ...f.preview });
    expect(await readdir(f.rootDir)).toEqual(before);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it('refuses missing, symlinked or nonprivate roots before opening the database', async () => {
    const f = await fixture();
    await chmod(f.rootDir, 0o755);
    await expect(
      runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs([]),
        f.dependencies,
      ),
    ).rejects.toThrow('RecipientRootUnavailable');
    expect(f.openDatabase).not.toHaveBeenCalled();
    await chmod(f.rootDir, 0o700);
    const link = path.join(f.rootDir, 'link');
    await symlink(f.rootDir, link);
    await expect(
      runRecipientLifecycleCommand(parseRecipientLifecycleArgs([]), {
        ...f.dependencies,
        rootDir: link,
      }),
    ).rejects.toThrow('RecipientRootUnavailable');
    await expect(
      runRecipientLifecycleCommand(parseRecipientLifecycleArgs([]), {
        ...f.dependencies,
        rootDir: path.join(f.rootDir, 'missing'),
      }),
    ).rejects.toThrow('RecipientRootUnavailable');
    expect(f.openDatabase).not.toHaveBeenCalled();
  });

  it('journals privileged intent before applying and records a completed result', async () => {
    const f = await fixture();
    expect(
      await runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs(applyArgs),
        f.dependencies,
      ),
    ).toMatchObject({ mode: 'apply', outcome: 'complete' });
    expect(f.calls).toEqual(['open', 'apply', 'close']);
    expect(f.apply).toHaveBeenCalledWith(
      'rotate',
      undefined,
      expect.objectContaining({
        expectedActiveId: activeId,
        expectedActiveFingerprint: activeFingerprint,
        expectedTargetId: null,
        expectedTargetState: null,
        expectedTargetFingerprint: null,
        expectedCohortDigest: digest,
      }),
    );
    const names = await readdir(f.rootDir);
    expect(names).not.toContain('promotion-signer-rotation.lock');
    const lines = (
      await readFile(
        path.join(f.rootDir, names.find(name => name.endsWith('.jsonl'))!),
        'utf8',
      )
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ phase: 'result', outcome: 'complete' });
    expect(lines[0].operationId).toEqual(lines[1].operationId);
  });

  it('refuses a stale cohort before journal or apply and preserves the existing lock', async () => {
    const f = await fixture();
    f.preview.cohort.digest = targetFingerprint;
    await expect(
      runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs(applyArgs),
        f.dependencies,
      ),
    ).rejects.toThrow('RecipientPreviewConflict');
    expect(f.apply).not.toHaveBeenCalled();
    expect(await readdir(f.rootDir)).toEqual(['manifest.json']);
    await writeFile(
      path.join(f.rootDir, 'promotion-signer-rotation.lock'),
      'foreign operator lock',
      { mode: 0o600 },
    );
    await expect(
      runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs(applyArgs),
        f.dependencies,
      ),
    ).rejects.toThrow('RecipientCommandBusy');
    expect(
      await readFile(
        path.join(f.rootDir, 'promotion-signer-rotation.lock'),
        'utf8',
      ),
    ).toBe('foreign operator lock');
  });

  it('preserves an unknown result without leaking raw adapter errors or retrying', async () => {
    const f = await fixture();
    f.apply.mockImplementationOnce(async () => {
      throw new Error('mongodb://user:private@host /private/key ciphertext');
    });
    await expect(
      runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs(applyArgs),
        f.dependencies,
      ),
    ).rejects.toThrow('RecipientOperationUnknown');
    expect(f.apply).toHaveBeenCalledTimes(1);
    const journal = await readFile(
      path.join(
        f.rootDir,
        (await readdir(f.rootDir)).find(name => name.endsWith('.jsonl'))!,
      ),
      'utf8',
    );
    expect(journal).toContain('"outcome":"unknown"');
    expect(journal).not.toMatch(/mongodb|private\/key|ciphertext/);
  });

  it('preserves a replacement lock and refuses cleanup uncertainty', async () => {
    const f = await fixture();
    const lockPath = path.join(f.rootDir, 'promotion-signer-rotation.lock');
    await expect(
      withPromotionRotationLock(f.rootDir, async () => {
        await unlink(lockPath);
        await writeFile(lockPath, 'replacement', { mode: 0o600 });
      }),
    ).rejects.toThrow('SignerRotationLockCleanupFailed');
    expect(await readFile(lockPath, 'utf8')).toBe('replacement');
  });

  it('creates private journals without chmod or deleting prior journals', async () => {
    const f = await fixture();
    await writeFile(
      path.join(f.rootDir, 'recipient-lifecycle-prior.jsonl'),
      'preserved',
      { mode: 0o600 },
    );
    // This fixture leaves an earlier journal beside the newly created one.
    f.apply.mockImplementationOnce(async () => undefined);
    await runRecipientLifecycleCommand(
      parseRecipientLifecycleArgs(applyArgs),
      f.dependencies,
    );
    const names = (await readdir(f.rootDir)).filter(name =>
      name.endsWith('.jsonl'),
    );
    expect(names).toHaveLength(2);
    for (const name of names)
      expect((await lstat(path.join(f.rootDir, name))).mode & 0o777).toBe(
        0o600,
      );
    expect(
      await readFile(
        path.join(f.rootDir, 'recipient-lifecycle-prior.jsonl'),
        'utf8',
      ),
    ).toBe('preserved');
  });

  it('records acknowledged partial results distinctly from unknown errors', async () => {
    const f = await fixture();
    f.apply.mockImplementationOnce(async () => {
      throw new RecipientLifecycleError('RecipientCASConflict', 'partial');
    });
    await expect(
      runRecipientLifecycleCommand(
        parseRecipientLifecycleArgs(applyArgs),
        f.dependencies,
      ),
    ).rejects.toThrow('RecipientOperationPartial');
    const journal = await readFile(
      path.join(
        f.rootDir,
        (await readdir(f.rootDir)).find(name => name.endsWith('.jsonl'))!,
      ),
      'utf8',
    );
    expect(JSON.parse(journal.trim().split('\n')[1])).toMatchObject({
      phase: 'result',
      outcome: 'partial',
    });
    expect(f.apply).toHaveBeenCalledTimes(1);
  });

  it.each(['revoke', 'destroy'] as const)(
    'requires exact %s target identity and state',
    operation => {
      const args = [
        ...applyArgs,
        '--operation',
        operation,
        '--target',
        targetId,
        '--expected-target-state',
        operation === 'revoke' ? 'retired' : 'revoked',
        '--expected-target-fingerprint',
        targetFingerprint,
      ].map(value => (value === 'none' ? targetId : value));
      expect(parseRecipientLifecycleArgs(args)).toMatchObject({
        operation,
        targetId,
        guard: {
          expectedTargetId: targetId,
          expectedTargetFingerprint: targetFingerprint,
          expectedTargetState: operation === 'revoke' ? 'retired' : 'revoked',
        },
      });
      const mismatchedTarget = [...args];
      mismatchedTarget[mismatchedTarget.indexOf('--target') + 1] = activeId;
      expect(() => parseRecipientLifecycleArgs(mismatchedTarget)).toThrow(
        'RecipientCommandUsage',
      );
    },
  );
});
