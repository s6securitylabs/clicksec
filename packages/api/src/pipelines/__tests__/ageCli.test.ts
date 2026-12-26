import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  AGE_BINARY_PATH,
  AGE_KEYGEN_BINARY_PATH,
  AgeCliError,
  type AgeSpawn,
  FixedAgeCli,
} from '@/pipelines/ageCli';

const PRIVATE_CANARY = 'AGE-SECRET-KEY-1-CLI-PRIVATE-CANARY';
const PLAINTEXT_CANARY = 'CLICKSEC-CLI-PLAINTEXT-CANARY';
const PUBLIC_PATH = '/var/lib/clicksec/keystore/public-key.pub';
const PRIVATE_PATH = '/var/lib/clicksec/keystore/private-key.key';

type FakeProcess = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: jest.Mock<boolean, [NodeJS.Signals?]>;
  pid: number;
};

const fakeProcess = (): FakeProcess => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn<boolean, [NodeJS.Signals?]>(() => true),
    pid: 4242,
  });
  child.kill.mockImplementation(() => {
    setImmediate(() => child.emit('close', null, 'SIGKILL'));
    return true;
  });
  return child;
};

const spawnHarness = () => {
  const children: FakeProcess[] = [];
  const spawn = jest.fn(() => {
    const child = fakeProcess();
    children.push(child);
    return child;
  }) satisfies AgeSpawn;
  return { children, spawn };
};

describe('fixed age CLI adapter', () => {
  it('encrypts to a supplied X25519 recipient with fixed flags', async () => {
    const recipient =
      'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6';
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn });
    const operation = cli.encryptToRecipient(
      Buffer.from(PLAINTEXT_CANARY),
      recipient,
    );
    setImmediate(() => {
      children[0].stdout.end(Buffer.from('bounded-ciphertext'));
      children[0].emit('close', 0, null);
    });

    await expect(operation).resolves.toEqual(Buffer.from('bounded-ciphertext'));
    expect(spawn).toHaveBeenCalledWith(
      AGE_BINARY_PATH,
      ['--encrypt', '--recipient', recipient],
      expect.objectContaining({ shell: false, env: {}, detached: true }),
    );
    expect(JSON.stringify(spawn.mock.calls)).not.toContain(PLAINTEXT_CANARY);
    await expect(
      cli.encryptToRecipient(Buffer.from('value'), 'not-an-age-recipient'),
    ).rejects.toMatchObject({ code: 'invalid_recipient' });
  });

  it('encrypts with fixed absolute path, fixed flags, no shell, and no secret argv or env', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn });
    const operation = cli.encrypt(Buffer.from(PLAINTEXT_CANARY), PUBLIC_PATH);
    const child = children[0];
    setImmediate(() => {
      child.stdout.end(Buffer.from('bounded-ciphertext'));
      child.emit('close', 0, null);
    });

    await expect(operation).resolves.toEqual(Buffer.from('bounded-ciphertext'));
    expect(spawn).toHaveBeenCalledWith(
      AGE_BINARY_PATH,
      ['--encrypt', '--recipients-file', PUBLIC_PATH],
      expect.objectContaining({ shell: false, env: {}, detached: true }),
    );
    expect(JSON.stringify(spawn.mock.calls)).not.toContain(PLAINTEXT_CANARY);
  });

  it('uses the reaped child exit status when stdin closes before an empty write', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn });
    const operation = cli.encrypt(Buffer.alloc(0), PUBLIC_PATH);
    const child = children[0];
    setImmediate(() => {
      child.stdin.emit(
        'error',
        Object.assign(new Error('write EPIPE'), {
          code: 'EPIPE',
        }),
      );
      child.stdout.end(Buffer.from('bounded-ciphertext'));
      child.emit('close', 0, null);
    });

    await expect(operation).resolves.toEqual(Buffer.from('bounded-ciphertext'));
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('generates an identity without exposing private bytes in argv, env, or errors', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn });
    const operation = cli.generateIdentity();
    setImmediate(() => {
      children[0].stdout.end(Buffer.from(PRIVATE_CANARY));
      children[0].stderr.end(
        Buffer.from('public output is intentionally ignored'),
      );
      children[0].emit('close', 0, null);
      setImmediate(() => {
        children[1].stdout.end(Buffer.from('age1qqqqqqqqqq\n'));
        children[1].emit('close', 0, null);
      });
    });

    const generated = await operation;
    expect(generated.recipient).toBe('age1qqqqqqqqqq');
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      AGE_KEYGEN_BINARY_PATH,
      [],
      expect.objectContaining({ shell: false, env: {} }),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      AGE_KEYGEN_BINARY_PATH,
      ['-y'],
      expect.objectContaining({ shell: false, env: {} }),
    );
    expect(JSON.stringify(spawn.mock.calls)).not.toContain(PRIVATE_CANARY);
    generated.identity.fill(0);
  });

  it('kills a timed-out process group and returns a stable secret-free error', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn, timeoutMs: 5 });

    const operation = cli.decrypt(Buffer.from(PLAINTEXT_CANARY), PRIVATE_PATH);
    children[0].stderr.end(Buffer.from(PRIVATE_CANARY));

    const error = await operation.catch(reason => reason);
    expect(error).toBeInstanceOf(AgeCliError);
    expect(error).toMatchObject({ code: 'timeout' });
    expect(String(error)).not.toContain(PRIVATE_CANARY);
    expect(String(error)).not.toContain(PLAINTEXT_CANARY);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('runs 4 at once, lets the others wait and gives each its own answer', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn });
    const all = Array.from({ length: 10 }, (_, i) =>
      cli
        .encrypt(Buffer.from(`${i}`), PUBLIC_PATH)
        .catch((error: unknown) => error),
    );
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setImmediate(resolve));
      expect(spawn).toHaveBeenCalledTimes(Math.min(10, i + 4));
      children[i].stdout.end(Buffer.from(`answer ${i}`));
      // A run that fails gives its place to the next one too.
      children[i].emit('close', i === 5 ? 1 : 0, null);
    }
    const answers = await Promise.all(all);
    expect(answers[5]).toMatchObject({ code: 'process_failed' });
    expect(answers.filter(Buffer.isBuffer).map(String)).toEqual(
      [0, 1, 2, 3, 4, 6, 7, 8, 9].map(i => `answer ${i}`),
    );
  });

  it('rejects saturation before spawning another process', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn, maxConcurrent: 1, maxWaiting: 0 });
    const first = cli.encrypt(Buffer.from('first'), PUBLIC_PATH);

    await expect(
      cli.encrypt(Buffer.from('second'), PUBLIC_PATH),
    ).rejects.toMatchObject({ code: 'busy' });
    expect(spawn).toHaveBeenCalledTimes(1);
    children[0].stdout.end(Buffer.from('ciphertext'));
    children[0].emit('close', 0, null);
    await first;
  });

  it('kills the child and emits no partial output when stdout exceeds its bound', async () => {
    const { children, spawn } = spawnHarness();
    const cli = new FixedAgeCli({ spawn, maxOutputBytes: 4 });
    const operation = cli.encrypt(Buffer.from('value'), PUBLIC_PATH);
    children[0].stdout.write(Buffer.from('oversized'));

    await expect(operation).rejects.toMatchObject({ code: 'output_limit' });
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });
});
