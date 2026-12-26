import { spawn } from 'node:child_process';

import {
  collectorVersion,
  resetVerifiedCollectorVersionForTests,
  verifiedCollectorVersion,
} from '@/pipelines/previewProcess';

jest.mock('node:child_process', () => {
  const actual =
    jest.requireActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  return { ...actual, spawn: jest.fn(actual.spawn) };
});

const actualSpawn =
  jest.requireActual<typeof import('node:child_process')>(
    'node:child_process',
  ).spawn;
const mockedSpawn = jest.mocked(spawn);

/** Stands in for the pinned binary with a shell script of known behaviour. */
const collectorBehaves = (script: string) =>
  mockedSpawn.mockImplementation((_binary, _args, options) =>
    actualSpawn('/bin/sh', ['-c', script], options),
  );

const ANSWERS = "printf 'otelcol-hyperdx version 0.167.0\\n'";
const cwd = process.cwd();

describe('collectorVersion', () => {
  let errors: jest.SpyInstance;
  beforeEach(() => {
    mockedSpawn.mockReset();
    resetVerifiedCollectorVersionForTests();
    errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errors.mockRestore());

  it('accepts only the pinned version', async () => {
    collectorBehaves(ANSWERS);
    await expect(collectorVersion(cwd, 5_000)).resolves.toBe('v0.167.0');

    collectorBehaves("printf 'otelcol-hyperdx version 0.156.0\\n'");
    await expect(collectorVersion(cwd, 5_000)).rejects.toMatchObject({
      code: 'collector_failed',
    });
  });

  it('reports a check that outlives its budget as a timeout, not a Collector failure', async () => {
    // A cold 231 MB binary on a contended 0.5 CPU runner took 1.9–6.8 s to
    // answer --version (2026-09-25); the old fixed 2 s kill reported that as
    // "Collector exited unsuccessfully".
    collectorBehaves(`sleep 5; ${ANSWERS}`);
    const started = Date.now();
    await expect(collectorVersion(cwd, 200)).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"phase":"version"'),
    );
  });

  it('waits as long as the budget allows for a slow first answer', async () => {
    collectorBehaves(`sleep 0.5; ${ANSWERS}`);
    await expect(collectorVersion(cwd, 5_000)).resolves.toBe('v0.167.0');
  });
});

describe('verifiedCollectorVersion', () => {
  let errors: jest.SpyInstance;
  beforeEach(() => {
    mockedSpawn.mockReset();
    resetVerifiedCollectorVersionForTests();
    errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errors.mockRestore());

  it('spawns the check once for concurrent and later callers', async () => {
    collectorBehaves(`sleep 0.2; ${ANSWERS}`);
    const deadline = Date.now() + 5_000;
    await expect(
      Promise.all([
        verifiedCollectorVersion(cwd, deadline),
        verifiedCollectorVersion(cwd, deadline),
      ]),
    ).resolves.toEqual(['v0.167.0', 'v0.167.0']);
    await expect(verifiedCollectorVersion(cwd, deadline)).resolves.toBe(
      'v0.167.0',
    );
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
  });

  it('does not remember a failed check, so the next job retries it', async () => {
    collectorBehaves('exit 3');
    await expect(
      verifiedCollectorVersion(cwd, Date.now() + 5_000),
    ).rejects.toMatchObject({ code: 'collector_failed' });

    collectorBehaves(ANSWERS);
    await expect(
      verifiedCollectorVersion(cwd, Date.now() + 5_000),
    ).resolves.toBe('v0.167.0');
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
  });

  it('bounds a caller by its own deadline while a slower shared check continues', async () => {
    collectorBehaves(`sleep 1; ${ANSWERS}`);
    const boot = verifiedCollectorVersion(cwd, Date.now() + 5_000);
    await expect(
      verifiedCollectorVersion(cwd, Date.now() + 100),
    ).rejects.toMatchObject({ code: 'timeout' });
    // The shared check was not killed by the impatient caller.
    await expect(boot).resolves.toBe('v0.167.0');
    await expect(verifiedCollectorVersion(cwd, Date.now() + 100)).resolves.toBe(
      'v0.167.0',
    );
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
  });

  it('refuses immediately when the deadline has already passed', async () => {
    collectorBehaves(ANSWERS);
    await expect(
      verifiedCollectorVersion(cwd, Date.now() - 1),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});
