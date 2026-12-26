import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type { GeneratedAgeIdentity } from '@/pipelines/keys';

export const AGE_BINARY_PATH = '/opt/clicksec/bin/age';
export const AGE_KEYGEN_BINARY_PATH = '/opt/clicksec/bin/age-keygen';
export const PIPELINE_KEYSTORE_ROOT = '/var/lib/clicksec/keystore';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_INPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_MAX_CONCURRENT = 4;
/** One run takes some milliseconds, so even a full line is short. */
const DEFAULT_MAX_WAITING = 200;

type AgeCliErrorCode =
  | 'busy'
  | 'input_limit'
  | 'invalid_identity'
  | 'invalid_recipient'
  | 'invalid_key_path'
  | 'output_limit'
  | 'process_failed'
  | 'stderr_limit'
  | 'timeout';

export class AgeCliError extends Error {
  readonly code: AgeCliErrorCode;

  constructor(code: AgeCliErrorCode) {
    super(`AgeCliError:${code}`);
    this.name = 'AgeCliError';
    this.code = code;
  }
}

export type AgeChildProcess = {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): AgeChildProcess;
  once(event: 'error', listener: (error: Error) => void): AgeChildProcess;
};

type AgeSpawnOptions = {
  detached: boolean;
  env: NodeJS.ProcessEnv;
  shell: false;
};

export type AgeSpawn = (
  command: string,
  args: readonly string[],
  options: AgeSpawnOptions,
) => AgeChildProcess;

type FixedAgeCliOptions = {
  spawn?: AgeSpawn;
  detached?: boolean;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  maxConcurrent?: number;
  /** How many more may wait for their turn. After that they fail as busy. */
  maxWaiting?: number;
};

const spawnAge: AgeSpawn = (command, args, options) =>
  spawn(command, args, options);

const assertKeyPath = (value: string, extension: '.key' | '.pub') => {
  const relative = path.relative(PIPELINE_KEYSTORE_ROOT, value);
  if (
    !path.isAbsolute(value) ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    !value.endsWith(extension)
  ) {
    throw new AgeCliError('invalid_key_path');
  }
};

export class FixedAgeCli {
  private readonly spawnProcess: AgeSpawn;
  private readonly timeoutMs: number;
  private readonly maxInputBytes: number;
  private readonly maxOutputBytes: number;
  private readonly maxConcurrent: number;
  private readonly maxWaiting: number;
  private readonly detached: boolean;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(options: FixedAgeCliOptions = {}) {
    this.spawnProcess = options.spawn ?? spawnAge;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.maxWaiting = options.maxWaiting ?? DEFAULT_MAX_WAITING;
    this.detached = options.detached ?? true;
  }

  async generateIdentity(): Promise<GeneratedAgeIdentity> {
    const identity = await this.run(
      AGE_KEYGEN_BINARY_PATH,
      [],
      Buffer.alloc(0),
    );
    try {
      if (!identity.toString('utf8').includes('AGE-SECRET-KEY-1')) {
        throw new AgeCliError('invalid_identity');
      }
      const recipientBytes = await this.run(
        AGE_KEYGEN_BINARY_PATH,
        ['-y'],
        identity,
      );
      const recipient = recipientBytes.toString('utf8').trim();
      recipientBytes.fill(0);
      if (!/^age1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(recipient)) {
        throw new AgeCliError('invalid_identity');
      }
      return { identity, recipient };
    } catch (error) {
      identity.fill(0);
      throw error;
    }
  }

  async encrypt(input: Buffer, recipientPath: string): Promise<Buffer> {
    assertKeyPath(recipientPath, '.pub');
    return this.run(
      AGE_BINARY_PATH,
      ['--encrypt', '--recipients-file', recipientPath],
      input,
    );
  }

  async encryptToRecipient(input: Buffer, recipient: string): Promise<Buffer> {
    if (
      recipient.length < 60 ||
      recipient.length > 128 ||
      !/^age1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(recipient)
    ) {
      throw new AgeCliError('invalid_recipient');
    }
    return this.run(
      AGE_BINARY_PATH,
      ['--encrypt', '--recipient', recipient],
      input,
    );
  }

  async decrypt(input: Buffer, identityPath: string): Promise<Buffer> {
    assertKeyPath(identityPath, '.key');
    return this.run(
      AGE_BINARY_PATH,
      ['--decrypt', '--identity', identityPath],
      input,
    );
  }

  private async run(
    binary: string,
    args: readonly string[],
    input: Buffer,
  ): Promise<Buffer> {
    if (input.byteLength > this.maxInputBytes) {
      throw new AgeCliError('input_limit');
    }
    if (this.active < this.maxConcurrent) this.active += 1;
    else if (this.waiting.length < this.maxWaiting)
      await new Promise<void>(resolve => this.waiting.push(resolve));
    else throw new AgeCliError('busy');
    try {
      return await this.spawnAndCollect(binary, args, input);
    } finally {
      // The next in line takes over this place.
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }

  private spawnAndCollect(
    binary: string,
    args: readonly string[],
    input: Buffer,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = this.spawnProcess(binary, args, {
        detached: this.detached,
        env: {},
        shell: false,
      });
      const output: Buffer[] = [];
      let outputBytes = 0;
      let stderrBytes = 0;
      let forcedError: AgeCliError | undefined;
      let settled = false;

      const terminate = () => {
        child.kill('SIGKILL');
        if (this.detached && child.pid != null) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // The direct child kill above is authoritative when no group exists.
          }
        }
      };
      const force = (code: AgeCliErrorCode) => {
        forcedError ??= new AgeCliError(code);
        terminate();
      };
      const timer = setTimeout(() => force('timeout'), this.timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        outputBytes += chunk.byteLength;
        if (outputBytes > this.maxOutputBytes) {
          force('output_limit');
          return;
        }
        output.push(Buffer.from(chunk));
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > MAX_STDERR_BYTES) force('stderr_limit');
      });
      child.stdin.on('error', () => {
        // A fast successful command (notably age-keygen) may close stdin before
        // Node flushes an empty write. The reaped exit status below remains the
        // authoritative success/failure signal; the deadline still bounds a
        // child that never exits.
      });
      child.once('error', () => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(new AgeCliError('process_failed'));
      });
      child.once('close', code => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (forcedError != null) {
          reject(forcedError);
          return;
        }
        if (code !== 0) {
          reject(new AgeCliError('process_failed'));
          return;
        }
        resolve(Buffer.concat(output, outputBytes));
      });
      child.stdin.end(input);
    });
  }
}
