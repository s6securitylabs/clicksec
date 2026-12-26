import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { z } from 'zod';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';

const phaseMs = 18_000;
const cleanupMs = 8_000;
const kinds = ['hot', 'storage', 'mongo'] as const;
const metadata = z.strictObject({
  teamId: z.string().regex(/^[a-f0-9]{24}$/),
  database: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,100}$/),
  foreignDatabase: z.string().regex(/^cs_usage_foreign_[a-zA-Z0-9_]{1,64}$/),
  joinUseNulls: z.literal('0'),
});
export type HotUsageFixtureMetadata = z.infer<typeof metadata>;
export type HotUsageFixtureIdentity = {
  owner: string;
  directory: string;
  dev: number;
  ino: number;
  containers: { hot: string; storage: string; mongo: string };
};
export type HotUsageFixtureRequest =
  | { operation: 'setup' | 'usage' | 'populate' | 'foreign' }
  | { operation: 'observe'; database: 'owned' | 'foreign' }
  | { operation: 'rename'; missing: boolean };
export type HotUsageFixtureWorker = {
  call: (request: HotUsageFixtureRequest) => Promise<unknown>;
  stopAndJoin: (signal: AbortSignal) => Promise<boolean>;
};
export type HotUsageFixtureEffects = {
  reserve: () => HotUsageFixtureIdentity;
  spawn: (identity: HotUsageFixtureIdentity) => HotUsageFixtureWorker;
  inspect: (
    name: string,
    signal: AbortSignal,
  ) => Promise<'absent' | { owner: string }>;
  remove: (name: string, signal: AbortSignal) => Promise<void>;
  directoryStatus: (
    identity: HotUsageFixtureIdentity,
  ) => Promise<'absent' | 'owned' | 'foreign'>;
  removeDirectory: (identity: HotUsageFixtureIdentity) => Promise<void>;
};
export type HotUsageFixtureReceipt = {
  sourceOnly: true;
  setupCompleted: boolean;
  cleanupObserved: boolean;
  clean: boolean;
  identity: HotUsageFixtureIdentity;
  unresolved: string[];
};
const unavailable = (phase: 'setup' | 'case' | 'worker') =>
  new Error(`Owned hot-usage ${phase} unavailable`);
const missing = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, 'code') === 'ENOENT';

/** Private fixed worker. IPC replies are correlation, never transport authority. */
export function spawnHotUsageSetupWorker(
  identity: HotUsageFixtureIdentity,
  environment: NodeJS.ProcessEnv = process.env,
): HotUsageFixtureWorker {
  const env = Object.fromEntries(
    [
      'PATH',
      'CLICKSEC_HOT_USAGE_BUILD_MANIFEST',
      'CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256',
    ].flatMap(key => {
      const value = Reflect.get(environment, key);
      return typeof value === 'string' ? [[key, value]] : [];
    }),
  );
  const child = spawn(
    process.execPath,
    [resolve(__dirname, 'hotUsageReconciliationSetupWorker.cjs')],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...env, NODE_ENV: 'test' },
    },
  );
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: () => void }
  >();
  let sequence = 0;
  let stopped = false;
  let didExit = false;
  const exited = new Promise<void>(done => {
    child.once('close', () => {
      didExit = true;
      done();
    });
  });
  const refuse = () => {
    for (const request of pending.values()) request.reject();
    pending.clear();
  };
  child.once('error', refuse);
  child.once('exit', refuse);
  child.on('message', (value: unknown) => {
    if (stopped) return;
    const reply = z
      .strictObject({
        id: z.number().int().positive().safe(),
        ok: z.boolean(),
        data: z.unknown().optional(),
      })
      .safeParse(value);
    if (!reply.success) {
      refuse();
      return;
    }
    const request = pending.get(reply.data.id);
    if (!request) {
      refuse();
      return;
    }
    pending.delete(reply.data.id);
    if (reply.data.ok) request.resolve(reply.data.data);
    else request.reject();
  });
  const groupExists = () => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ESRCH'
      )
        return false;
      return true;
    }
  };
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child.pid || !groupExists()) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* Independent join below must still succeed. */
    }
  };
  return {
    call: request =>
      new Promise<unknown>((yes, no) => {
        if (stopped || didExit || !child.connected) {
          no(unavailable('worker'));
          return;
        }
        const id = ++sequence;
        pending.set(id, {
          resolve: yes,
          reject: () => no(unavailable('worker')),
        });
        child.send({ id, request, identity }, error => {
          if (error) refuse();
        });
      }),
    stopAndJoin: async signal => {
      stopped = true;
      refuse();
      signalGroup('SIGTERM');
      const softUntil = Date.now() + 250;
      while (!signal.aborted && groupExists() && Date.now() < softUntil)
        await new Promise<void>(done => setTimeout(done, 10));
      signalGroup('SIGKILL');
      const joinUntil = Date.now() + 1_250;
      while (
        !signal.aborted &&
        (!didExit || groupExists()) &&
        Date.now() < joinUntil
      )
        await new Promise<void>(done => setTimeout(done, 10));
      if (!didExit || groupExists()) return false;
      await exited;
      return true;
    },
  };
}

const docker = async (args: string[], signal: AbortSignal) => {
  const result = await execFile('docker', args, {
    signal,
    timeout: 1_500,
    maxBuffer: 64 * 1024,
  });
  return result.stdout;
};
const defaultEffects: HotUsageFixtureEffects = {
  reserve: () => {
    // Both guards precede all file/process/resource effects.
    if (process.platform !== 'linux' || process.env.JEST_RETRY_TIMES !== '0')
      throw unavailable('setup');
    requireArchiveNativeFetch();
    if (
      !process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST ||
      !/^[a-f0-9]{64}$/.test(
        process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256 ?? '',
      )
    )
      throw unavailable('setup');
    const owner = `clicksec-hot-cost-${process.pid}-${randomUUID().replaceAll('-', '')}`;
    // The exact fresh path is known before mkdir. Even an incomplete descriptor
    // acquisition returns this owner handle with unknown inode (0), never a
    // forgotten directory. Unknown identity is refused, recorded and not removed.
    const directory = resolve(tmpdir(), owner);
    let dev = 0;
    let ino = 0;
    let descriptor: number | undefined;
    try {
      mkdirSync(directory, { mode: 0o700 });
      descriptor = openSync(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const entry = fstatSync(descriptor);
      if (
        !entry.isDirectory() ||
        entry.uid !== process.getuid?.() ||
        (entry.mode & 0o077) !== 0
      )
        throw unavailable('setup');
      dev = entry.dev;
      ino = entry.ino;
    } catch {
      /* Preserve exact unresolved ownership in the returned handle. */
    } finally {
      if (descriptor != null) {
        try {
          closeSync(descriptor);
        } catch {
          dev = 0;
          ino = 0;
        }
      }
    }
    return {
      owner,
      directory,
      dev,
      ino,
      containers: {
        hot: `${owner}-ch`,
        storage: `${owner}-s3`,
        mongo: `${owner}-mongo`,
      },
    };
  },
  spawn: spawnHotUsageSetupWorker,
  inspect: async (name, signal) => {
    try {
      const labels: unknown = JSON.parse(
        await docker(
          ['inspect', '--format', '{{json .Config.Labels}}', name],
          signal,
        ),
      );
      const parsed = z.record(z.string()).parse(labels);
      const owner = new Map(Object.entries(parsed)).get(
        'clicksec.runtime.owner',
      );
      return { owner: owner ?? '' };
    } catch {
      const names = await docker(
        ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'],
        signal,
      );
      if (names.trim() === '') return 'absent';
      throw unavailable('worker');
    }
  },
  remove: async (name, signal) => {
    await docker(['rm', '-f', '-v', name], signal);
  },
  directoryStatus: async identity => {
    try {
      const entry = await lstat(identity.directory);
      return entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        entry.dev === identity.dev &&
        entry.ino === identity.ino
        ? 'owned'
        : 'foreign';
    } catch (error) {
      if (missing(error)) return 'absent';
      throw unavailable('worker');
    }
  },
  removeDirectory: async identity => {
    const entry = await lstat(identity.directory);
    if (
      !entry.isDirectory() ||
      entry.dev !== identity.dev ||
      entry.ino !== identity.ino
    )
      throw unavailable('worker');
    await rm(identity.directory, { recursive: true, force: false });
  },
};

/** Reserve synchronously; the caller keeps this handle even when setup fails. */
export function reserveHotUsageReconciliationFixture(
  effects: HotUsageFixtureEffects = defaultEffects,
) {
  const identity = structuredClone(effects.reserve());
  let worker: HotUsageFixtureWorker | undefined;
  let setupCompleted = false;
  let closed = false;
  let closePromise: Promise<HotUsageFixtureReceipt> | undefined;
  let phaseTimer: ReturnType<typeof setTimeout> | undefined;
  let phaseFailure: Promise<never> | undefined;
  let rejectPhase: (() => void) | undefined;
  let ready: HotUsageFixtureMetadata | undefined;
  let lastReceipt: HotUsageFixtureReceipt = {
    sourceOnly: true,
    setupCompleted: false,
    cleanupObserved: false,
    clean: false,
    identity: structuredClone(identity),
    unresolved: ['unobserved'],
  };
  const endPhase = () => {
    clearTimeout(phaseTimer);
    phaseTimer = undefined;
    rejectPhase = undefined;
    phaseFailure = undefined;
  };
  const beginPhase = (phase: 'setup' | 'case') => {
    endPhase();
    phaseFailure = new Promise<never>((_, reject) => {
      rejectPhase = () => reject(unavailable(phase));
    });
    // A quiet case has no request racing this promise yet.
    void phaseFailure.catch(() => {});
    phaseTimer = setTimeout(() => {
      rejectPhase?.();
      void close();
    }, phaseMs);
  };
  const bounded = async <T>(operation: Promise<T>, signal: AbortSignal) => {
    if (signal.aborted) throw unavailable('worker');
    let reject!: () => void;
    const expired = new Promise<never>((_, no) => {
      reject = () => no(unavailable('worker'));
    });
    signal.addEventListener('abort', reject, { once: true });
    try {
      return await Promise.race([operation, expired]);
    } finally {
      signal.removeEventListener('abort', reject);
    }
  };
  const close = (): Promise<HotUsageFixtureReceipt> => {
    if (closePromise) return closePromise;
    closed = true;
    rejectPhase?.();
    endPhase();
    closePromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cleanupMs);
      const unresolved: string[] = [];
      let joined = worker == null;
      try {
        if (worker) {
          try {
            joined = await bounded(
              worker.stopAndJoin(controller.signal),
              controller.signal,
            );
          } catch {
            joined = false;
          }
        }
        if (!joined)
          unresolved.push(
            'worker',
            ...kinds.map(kind => `container:${kind}`),
            'directory',
          );
        else {
          const checks = await Promise.all(
            kinds.map(async kind => {
              const name = new Map(Object.entries(identity.containers)).get(
                kind,
              );
              if (!name) return `container:${kind}`;
              try {
                const observed = await bounded(
                  effects.inspect(name, controller.signal),
                  controller.signal,
                );
                if (observed !== 'absent') {
                  if (observed.owner !== identity.owner)
                    return `container:${kind}`;
                  await bounded(
                    effects.remove(name, controller.signal),
                    controller.signal,
                  );
                  if (
                    (await bounded(
                      effects.inspect(name, controller.signal),
                      controller.signal,
                    )) !== 'absent'
                  )
                    return `container:${kind}`;
                }
                return null;
              } catch {
                return `container:${kind}`;
              }
            }),
          );
          unresolved.push(
            ...checks.filter((value): value is string => value != null),
          );
          try {
            const observed = await bounded(
              effects.directoryStatus(identity),
              controller.signal,
            );
            if (observed === 'foreign') unresolved.push('directory');
            else if (observed === 'owned') {
              await bounded(
                effects.removeDirectory(identity),
                controller.signal,
              );
              if (
                (await bounded(
                  effects.directoryStatus(identity),
                  controller.signal,
                )) !== 'absent'
              )
                unresolved.push('directory');
            }
          } catch {
            unresolved.push('directory');
          }
        }
      } finally {
        clearTimeout(timer);
      }
      lastReceipt = {
        sourceOnly: true,
        setupCompleted,
        cleanupObserved: joined && unresolved.length === 0,
        clean: joined && unresolved.length === 0,
        identity: structuredClone(identity),
        unresolved,
      };
      return structuredClone(lastReceipt);
    })();
    return closePromise;
  };
  return {
    get identity() {
      return structuredClone(identity);
    },
    receipt: () => structuredClone(lastReceipt),
    start: async () => {
      if (worker || closed) throw unavailable('setup');
      if (identity.ino <= 0) {
        await close();
        throw unavailable('setup');
      }
      beginPhase('setup');
      try {
        worker = effects.spawn(structuredClone(identity));
        const response = await Promise.race([
          worker.call({ operation: 'setup' }),
          phaseFailure!,
        ]);
        if (closed) throw unavailable('setup');
        ready = metadata.parse(response);
        setupCompleted = true;
        endPhase();
        return structuredClone(ready);
      } catch {
        await close();
        throw unavailable('setup');
      }
    },
    beginCase: () => {
      if (!setupCompleted || closed) throw unavailable('case');
      beginPhase('case');
    },
    endCase: endPhase,
    perform: async (
      request:
        | Exclude<
            HotUsageFixtureRequest,
            { operation: 'setup' | 'usage' | 'populate' | 'foreign' }
          >
        | { operation: 'usage' | 'populate' | 'foreign' },
    ) => {
      if (!worker || !ready || !phaseFailure || closed)
        throw unavailable('case');
      try {
        const response = await Promise.race([
          worker.call(request),
          phaseFailure,
        ]);
        if (closed) throw unavailable('case');
        return response;
      } catch {
        await close();
        throw unavailable('case');
      }
    },
    close,
  };
}
