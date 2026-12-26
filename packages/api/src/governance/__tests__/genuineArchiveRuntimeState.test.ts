import { loadGenuineArchiveRuntimeState } from '@/testSupport/genuineArchiveRuntimeState';

const owner = {
  directory: '/tmp/clicksec-native-archive-owned',
  teamId: 'a'.repeat(24),
  pipelineId: 'b'.repeat(24),
  manifests: [
    {
      table: 'otel_logs' as const,
      manifestId: '7dd9cc99-7248-47ae-a66f-5b4d0604c614',
      originals: [
        {
          key: 'owned/original',
          versionId: 'original-v1',
          lastModified: 'Tue, 06 Oct 2026 01:00:00 GMT',
          storageDate: 'Tue, 06 Oct 2026 01:00:02 GMT',
        },
      ],
    },
  ],
};
const absent = () =>
  Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));

it('persists the actual private listener ports and session identity once, then reuses them after a process crash', async () => {
  let recorded = '';
  const read = jest.fn(async () => recorded || absent());
  const write = jest.fn(async (_path: string, value: string) => {
    recorded = value;
  });
  const ports = jest
    .fn()
    .mockResolvedValueOnce(38100)
    .mockResolvedValueOnce(38101)
    .mockResolvedValueOnce(38102)
    .mockResolvedValueOnce(38103);
  const first = await loadGenuineArchiveRuntimeState(owner, {
    read,
    write,
    port: ports,
  });
  expect(first).toMatchObject({
    apiPort: 38100,
    appPort: 38101,
    opampPort: 38102,
    relayPort: 38103,
  });
  expect(first.sessionSecret).toMatch(/^[a-f0-9-]{36}$/);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0]).toBe(
    `${owner.directory}/genuine-runtime-state.json`,
  );
  const resumed = await loadGenuineArchiveRuntimeState(owner, {
    read,
    write,
    port: ports,
  });
  expect(resumed).toEqual(first);
  expect(ports).toHaveBeenCalledTimes(4);
  expect(write).toHaveBeenCalledTimes(1);
});

it('refuses a changed owned manifest instead of changing the retained storage transport', async () => {
  let recorded = '';
  const ports = jest
    .fn()
    .mockResolvedValueOnce(38200)
    .mockResolvedValueOnce(38201)
    .mockResolvedValueOnce(38202)
    .mockResolvedValueOnce(38203);
  const dependencies = {
    read: async () => recorded || absent(),
    write: async (_path: string, value: string) => {
      recorded = value;
    },
    port: ports,
  };
  await loadGenuineArchiveRuntimeState(owner, dependencies);
  await expect(
    loadGenuineArchiveRuntimeState(
      { ...owner, pipelineId: 'c'.repeat(24) },
      dependencies,
    ),
  ).rejects.toThrow('Owned mature archive process state is unavailable');
  expect(ports).toHaveBeenCalledTimes(4);
});

it.each([
  'invalid',
  JSON.stringify({ version: 'unowned', sessionSecret: 'private-secret' }),
])(
  'refuses unreadable state without copying it into diagnostics',
  async encoded => {
    const write = jest.fn();
    const ports = jest.fn();
    await expect(
      loadGenuineArchiveRuntimeState(owner, {
        read: async () => encoded,
        write,
        port: ports,
      }),
    ).rejects.toThrow('Owned mature archive process state is unavailable');
    expect(write).not.toHaveBeenCalled();
    expect(ports).not.toHaveBeenCalled();
  },
);

it('refuses repeated ports and unsafe file reads before starting any process', async () => {
  const write = jest.fn();
  await expect(
    loadGenuineArchiveRuntimeState(owner, {
      read: absent,
      write,
      port: async () => 38300,
    }),
  ).rejects.toThrow('Owned mature archive process state is unavailable');
  await expect(
    loadGenuineArchiveRuntimeState(owner, {
      read: async () => {
        throw new Error('unsafe-private-file');
      },
      write,
      port: async () => 38300,
    }),
  ).rejects.toThrow('Owned mature archive process state is unavailable');
  expect(write).not.toHaveBeenCalled();
});
