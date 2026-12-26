import { assertGenuineArchiveResourcesOwned } from '@/testSupport/genuineArchiveOwnership';

const owner = 'clicksec-archive-1234-abcdef12';
const fixture = {
  containers: {
    hot: `${owner}-ch`,
    storage: `${owner}-s3`,
    mongo: `${owner}-mongo`,
  },
};

it('checks only the three recorded containers and requires the same live owner label', async () => {
  const inspect = jest.fn(async () => JSON.stringify({ owner, running: true }));
  await expect(
    assertGenuineArchiveResourcesOwned(fixture, inspect),
  ).resolves.toBeUndefined();
  expect(inspect.mock.calls).toEqual(
    Object.values(fixture.containers).map(name => [name]),
  );
});

it.each([
  JSON.stringify({ owner: 'other-owner', running: true }),
  JSON.stringify({ owner, running: false }),
  JSON.stringify({ running: true }),
  'unavailable',
])(
  'refuses an unowned or unavailable retained resource without exposing native diagnostics',
  async raw => {
    const inspect = jest.fn(async () => raw);
    await expect(
      assertGenuineArchiveResourcesOwned(fixture, inspect),
    ).rejects.toThrow('Owned genuine archive resources are unavailable');
    expect(inspect).toHaveBeenCalledTimes(1);
  },
);

it('does not expose a failed native inspection or move on to another container', async () => {
  const inspect = jest.fn(async () => {
    throw new Error('private native diagnostic');
  });
  await expect(
    assertGenuineArchiveResourcesOwned(fixture, inspect),
  ).rejects.toThrow('Owned genuine archive resources are unavailable');
  expect(inspect).toHaveBeenCalledTimes(1);
});
