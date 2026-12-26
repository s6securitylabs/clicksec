import { createHash } from 'node:crypto';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  type HotUsageFixtureEffects,
  type HotUsageFixtureIdentity,
  type HotUsageFixtureWorker,
  reserveHotUsageReconciliationFixture,
  spawnHotUsageSetupWorker,
} from '@/governance/testSupport/hotUsageReconciliationFixture';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

jest.retryTimes(0);
const identity: HotUsageFixtureIdentity = {
  owner: 'clicksec-hot-cost-offline',
  directory: '/tmp/clicksec-hot-cost-offline',
  dev: 1,
  ino: 2,
  containers: {
    hot: 'clicksec-hot-cost-offline-ch',
    storage: 'clicksec-hot-cost-offline-s3',
    mongo: 'clicksec-hot-cost-offline-mongo',
  },
};
const ready = {
  teamId: '100000000000000000000001',
  database: 'cs_offline_owned',
  foreignDatabase: 'cs_usage_foreign_offline',
  joinUseNulls: '0',
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => {
    resolve = yes;
  });
  return { promise, resolve };
}
function adapters() {
  const events: string[] = [];
  const present = new Set(Object.values(identity.containers));
  let directoryPresent = true;
  const worker: HotUsageFixtureWorker = {
    call: jest.fn(async () => structuredClone(ready)),
    stopAndJoin: jest.fn(async () => {
      events.push('joined');
      return true;
    }),
  };
  const effects: HotUsageFixtureEffects = {
    reserve: jest.fn(() => {
      events.push('reserved');
      return structuredClone(identity);
    }),
    spawn: jest.fn(() => {
      events.push('spawned');
      return worker;
    }),
    inspect: jest.fn(async name => {
      events.push(`inspect:${name}`);
      return present.has(name) ? { owner: identity.owner } : 'absent';
    }),
    remove: jest.fn(async name => {
      events.push(`remove:${name}`);
      present.delete(name);
    }),
    directoryStatus: jest.fn(async () =>
      directoryPresent ? 'owned' : 'absent',
    ),
    removeDirectory: jest.fn(async () => {
      events.push('remove:directory');
      directoryPresent = false;
    }),
  };
  return { effects, worker, events, present };
}
describe('private hot-usage fixture ownership and lifetime', () => {
  afterEach(() => jest.useRealTimers());
  it('returns exact copied ownership before spawning or awaiting setup', async () => {
    const f = adapters();
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    expect(f.events).toEqual(['reserved']);
    expect(fixture.identity).toEqual(identity);
    const exposed = fixture.identity;
    exposed.containers.hot = 'foreign';
    expect(fixture.identity.containers.hot).toBe(identity.containers.hot);
    expect((await fixture.close()).clean).toBe(true);
    expect(f.effects.spawn).not.toHaveBeenCalled();
  });
  it('joins setup before independently checking every exact resource', async () => {
    const f = adapters();
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await fixture.start();
    const receipt = await fixture.close();
    expect(receipt).toMatchObject({
      sourceOnly: true,
      setupCompleted: true,
      cleanupObserved: true,
      clean: true,
      unresolved: [],
    });
    expect(f.events.indexOf('joined')).toBeLessThan(
      f.events.indexOf(`inspect:${identity.containers.hot}`),
    );
    expect(f.effects.remove).toHaveBeenCalledTimes(3);
    expect(f.effects.inspect).toHaveBeenCalledTimes(6);
    expect(await fixture.close()).toEqual(receipt);
    expect(f.worker.stopAndJoin).toHaveBeenCalledTimes(1);
  });
  it('cleans reserved names after a lost setup acknowledgement and suppresses its secret', async () => {
    const f = adapters();
    f.worker.call = jest.fn(async () => {
      throw new Error('secret-password-from-subprocess');
    });
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await expect(fixture.start()).rejects.toThrow(
      'Owned hot-usage setup unavailable',
    );
    const receipt = await fixture.close();
    expect(receipt.setupCompleted).toBe(false);
    expect(receipt.clean).toBe(true);
    expect(JSON.stringify(receipt).includes('secret-password')).toBe(false);
    expect(f.effects.remove).toHaveBeenCalledTimes(3);
  });
  it('continues cleanup after one failure and never claims clean', async () => {
    const f = adapters();
    f.effects.remove = jest.fn(async name => {
      if (name === identity.containers.hot) throw new Error('secret-command');
      f.present.delete(name);
    });
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await fixture.start();
    const receipt = await fixture.close();
    expect(f.effects.remove).toHaveBeenCalledTimes(3);
    expect(f.effects.removeDirectory).toHaveBeenCalledTimes(1);
    expect(receipt.clean).toBe(false);
    expect(receipt.unresolved).toEqual(['container:hot']);
    expect(JSON.stringify(receipt).includes('secret-command')).toBe(false);
  });
  it('refuses foreign labels and changed directory identity without deleting them', async () => {
    const f = adapters();
    f.effects.inspect = jest.fn(async () => ({ owner: 'foreign' }));
    f.effects.directoryStatus = jest.fn(async () => 'foreign');
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    const receipt = await fixture.close();
    expect(f.effects.remove).not.toHaveBeenCalled();
    expect(f.effects.removeDirectory).not.toHaveBeenCalled();
    expect(receipt.clean).toBe(false);
    expect(receipt.unresolved).toEqual([
      'container:hot',
      'container:storage',
      'container:mongo',
      'directory',
    ]);
  });
  it('does not remove resources when the owned process group cannot be joined', async () => {
    const f = adapters();
    f.worker.stopAndJoin = jest.fn(async () => false);
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await fixture.start();
    const receipt = await fixture.close();
    expect(receipt.cleanupObserved).toBe(false);
    expect(receipt.clean).toBe(false);
    expect(receipt.unresolved).toContain('worker');
    expect(f.effects.inspect).not.toHaveBeenCalled();
    expect(f.effects.removeDirectory).not.toHaveBeenCalled();
  });
  it('ends an 18-second setup, joins and cleans before the original 30-second hook', async () => {
    jest.useFakeTimers();
    const f = adapters();
    const pending = deferred<unknown>();
    f.worker.call = jest.fn(() => pending.promise);
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    const failure = expect(fixture.start()).rejects.toThrow(
      'Owned hot-usage setup unavailable',
    );
    await jest.advanceTimersByTimeAsync(18_000);
    await failure;
    expect((await fixture.close()).clean).toBe(true);
    pending.resolve(ready);
    await Promise.resolve();
    expect(fixture.receipt().setupCompleted).toBe(false);
    expect(f.worker.stopAndJoin).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
  it('bounds an unresponsive join and retains honest unresolved ownership', async () => {
    jest.useFakeTimers();
    const f = adapters();
    f.worker.stopAndJoin = jest.fn(() => new Promise<boolean>(() => {}));
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await fixture.start();
    const closed = fixture.close();
    await jest.advanceTimersByTimeAsync(8_000);
    expect((await closed).unresolved).toContain('worker');
    expect(f.effects.remove).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
  it('refuses malformed ready metadata and still owns its cleanup', async () => {
    const f = adapters();
    f.worker.call = jest.fn(async () => ({
      ...ready,
      database: 'foreign; DROP DATABASE x',
    }));
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await expect(fixture.start()).rejects.toThrow(
      'Owned hot-usage setup unavailable',
    );
    expect((await fixture.close()).clean).toBe(true);
  });
  it('bounds each case lifetime and refuses late responses after closing', async () => {
    jest.useFakeTimers();
    const f = adapters();
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await fixture.start();
    fixture.beginCase();
    const pending = deferred<unknown>();
    f.worker.call = jest.fn(() => pending.promise);
    const failure = expect(
      fixture.perform({ operation: 'usage' }),
    ).rejects.toThrow('Owned hot-usage case unavailable');
    await jest.advanceTimersByTimeAsync(18_000);
    await failure;
    pending.resolve({ secret: 'late-response' });
    expect((await fixture.close()).clean).toBe(true);
    await expect(fixture.perform({ operation: 'usage' })).rejects.toThrow(
      'Owned hot-usage case unavailable',
    );
    expect(jest.getTimerCount()).toBe(0);
  });
  it('runs an actual offline worker refusal without packaged modules, networking or leaked diagnostics', async () => {
    const worker = spawnHotUsageSetupWorker(identity, {});
    await expect(worker.call({ operation: 'setup' })).rejects.toThrow(
      'Owned hot-usage worker unavailable',
    );
    expect(await worker.stopAndJoin(new AbortController().signal)).toBe(true);
  });
});

describe('unresolved early directory acquisition', () => {
  it('keeps the exact name after reserve cannot establish its inode and never spawns', async () => {
    const f = adapters();
    f.effects.reserve = jest.fn(() => ({
      ...structuredClone(identity),
      ino: 0,
      dev: 0,
    }));
    f.effects.directoryStatus = jest.fn(async () => 'foreign');
    const fixture = reserveHotUsageReconciliationFixture(f.effects);
    await expect(fixture.start()).rejects.toThrow(
      'Owned hot-usage setup unavailable',
    );
    const receipt = await fixture.close();
    expect(receipt.identity.directory).toBe(identity.directory);
    expect(receipt.clean).toBe(false);
    expect(receipt.unresolved).toEqual(['directory']);
    expect(f.effects.spawn).not.toHaveBeenCalled();
    expect(f.effects.removeDirectory).not.toHaveBeenCalled();
  });
});

const protocol = jest.requireActual<{
  verifyBuildManifest: (
    root: string,
    file: unknown,
    sha256: unknown,
  ) => { buildReceiptSha256: string; admitted: Map<string, string> };
  regularBytes: (file: string, limit?: number) => Buffer;
  seeds: string[];
  hotTables: string[];
}>('@/governance/testSupport/hotUsageReconciliationSetupWorker.cjs');
const sha256 = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const executableDigest = sha256(
  protocol.regularBytes(process.execPath, 128 * 1024 * 1024),
);

async function syntheticBuild() {
  const files = await createOwnedFileFixture('clicksec-hot-cost-offline-');
  const root = files.path('packages/api');
  const entries = [
    ['packages/api/src/router.ts', 'api-source/router.ts'],
    ['packages/api/build/router.js', 'api-build/router.js'],
    ['packages/common-utils/src/node.ts', 'common-source/node.ts'],
    ['packages/common-utils/dist/node.js', 'common-dist/node.js'],
    ...protocol.seeds.map(seed => [
      `docker/otel-collector/schema/seed/${seed}`,
      `schema/${seed}`,
    ]),
  ];
  for (const [name] of entries) {
    const parent = name.slice(0, name.lastIndexOf('/'));
    await files.mkdir(files.path(parent), { recursive: true });
    await files.write(files.path(name), `offline:${name}`);
  }
  const manifest = {
    version: 'clicksec.hot-usage-build.v1',
    sourceRoot: root,
    buildReceiptSha256: 'a'.repeat(64),
    files: entries
      .map(([name, scoped]) => ({
        path: scoped,
        sha256: sha256(`offline:${name}`),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    runtime: {
      nodeVersion: process.version,
      nodeExecutableSha256: executableDigest,
      modules: [] as { path: string; sha256: string }[],
    },
  };
  const file = files.path('build-manifest.json');
  const save = async () => {
    const body = JSON.stringify(manifest);
    await files.write(file, body);
    return sha256(body);
  };
  return { files, root, manifest, file, save };
}

describe('parent-pinned artifact identity refusal before API effects', () => {
  it('refuses unavailable manifest pins without attempting to load packaged API modules', () => {
    expect(() =>
      protocol.verifyBuildManifest('/unavailable', undefined, undefined),
    ).toThrow();
  });
  it('accepts exact synthetic inventories only as offline digest validation', async () => {
    const f = await syntheticBuild();
    try {
      const result = protocol.verifyBuildManifest(
        f.root,
        f.file,
        await f.save(),
      );
      expect(result.buildReceiptSha256).toBe('a'.repeat(64));
      expect(result.admitted.size).toBe(2);
      expect(protocol.seeds).toContain('00012_clicksec_archive_receipts.sql');
      expect(protocol.hotTables).toHaveLength(8);
    } finally {
      await f.files.close();
    }
  });
  it('refuses a wrong external manifest digest', async () => {
    const f = await syntheticBuild();
    try {
      await f.save();
      expect(() =>
        protocol.verifyBuildManifest(f.root, f.file, 'b'.repeat(64)),
      ).toThrow();
    } finally {
      await f.files.close();
    }
  });
  it.each(['source', 'build', 'common', 'seed'] as const)(
    'refuses a changed %s artifact instead of loading a mixed build',
    async kind => {
      const f = await syntheticBuild();
      try {
        const pin = await f.save();
        const target =
          kind === 'source'
            ? 'packages/api/src/router.ts'
            : kind === 'build'
              ? 'packages/api/build/router.js'
              : kind === 'common'
                ? 'packages/common-utils/dist/node.js'
                : 'docker/otel-collector/schema/seed/00012_clicksec_archive_receipts.sql';
        await f.files.write(f.files.path(target), 'changed');
        expect(() =>
          protocol.verifyBuildManifest(f.root, f.file, pin),
        ).toThrow();
      } finally {
        await f.files.close();
      }
    },
  );
  it('refuses missing inventory members and unexpected new source files', async () => {
    const f = await syntheticBuild();
    try {
      f.manifest.files.pop();
      const pin = await f.save();
      expect(() => protocol.verifyBuildManifest(f.root, f.file, pin)).toThrow();
      await f.files.write(
        f.files.path('packages/api/src/unexpected.ts'),
        'unexpected',
      );
      expect(() => protocol.verifyBuildManifest(f.root, f.file, pin)).toThrow();
    } finally {
      await f.files.close();
    }
  });
  it('refuses an unknown Node executable identity', async () => {
    const f = await syntheticBuild();
    try {
      f.manifest.runtime.nodeExecutableSha256 = 'b'.repeat(64);
      const pin = await f.save();
      expect(() => protocol.verifyBuildManifest(f.root, f.file, pin)).toThrow();
    } finally {
      await f.files.close();
    }
  });
  it('refuses a runtime dependency whose pinned bytes changed', async () => {
    const f = await syntheticBuild();
    try {
      const dependency = f.files.path('dependency.js');
      await f.files.write(dependency, 'original');
      f.manifest.runtime.modules.push({
        path: dependency,
        sha256: sha256('original'),
      });
      const pin = await f.save();
      await f.files.write(dependency, 'changed');
      expect(() => protocol.verifyBuildManifest(f.root, f.file, pin)).toThrow();
    } finally {
      await f.files.close();
    }
  });
});

describe('bounded descriptor artifact reads', () => {
  it('refuses an actual FIFO promptly without opening a network or waiting for a writer', async () => {
    const files = await createOwnedFileFixture('clicksec-hot-cost-offline-');
    try {
      const fifo = files.path('artifact.fifo');
      await execFile('mkfifo', [fifo], { timeout: 1_000 });
      expect(() => protocol.regularBytes(fifo)).toThrow();
    } finally {
      await files.close();
    }
  });
  it('enforces the bytes actually read even if the checked size understates a growing file', async () => {
    const files = await createOwnedFileFixture('clicksec-hot-cost-offline-');
    const nodeFs = jest.requireActual<typeof import('node:fs')>('node:fs');
    const stat = nodeFs.fstatSync;
    try {
      const target = files.path('growing.js');
      await files.write(target, '123456789');
      const spy = jest
        .spyOn(nodeFs, 'fstatSync')
        .mockImplementation((...args) => {
          const result = stat(...args);
          Object.assign(result, { size: 1 });
          return result;
        });
      try {
        expect(() => protocol.regularBytes(target, 4)).toThrow();
      } finally {
        spy.mockRestore();
      }
    } finally {
      await files.close();
    }
  });
});
