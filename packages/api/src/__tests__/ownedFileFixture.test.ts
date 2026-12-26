import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

it('supports private fixture files, controlled permission tests and safe removal', async () => {
  const fixture = await createOwnedFileFixture('clicksec-owned-files-');
  const file = fixture.path('admin.json');
  try {
    await fixture.write(file, 'private configuration', { mode: 0o600 });
    await expect(
      fixture.write(file, 'overwrite', { exclusive: true }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fixture.read(file)).toBe('private configuration');
    expect((await fixture.stat(file)).mode & 0o777).toBe(0o600);
    await fixture.chmod(file, 0o644);
    expect((await fixture.stat(file)).mode & 0o777).toBe(0o644);
    await fixture.mkdir(fixture.path('nested'), { mode: 0o700 });
    await fixture.write(fixture.path('nested/state.json'), '{}');
    expect(await fixture.read(fixture.path('nested/state.json'))).toBe('{}');
  } finally {
    await fixture.close();
  }
});

it('refuses traversal and foreign fixture paths before any write or chmod', async () => {
  const a = await createOwnedFileFixture('clicksec-owned-a-');
  const b = await createOwnedFileFixture('clicksec-owned-b-');
  try {
    const file = b.path('original');
    await b.write(file, 'original', { mode: 0o600 });
    expect(() => a.path('../escape')).toThrow();
    expect(() => a.path('/absolute')).toThrow();
    await expect(a.write(file, 'overwrite')).rejects.toThrow();
    await expect(a.chmod(file, 0o777)).rejects.toThrow();
    expect(await b.read(file)).toBe('original');
    expect((await b.stat(file)).mode & 0o777).toBe(0o600);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it('refuses symlink file and parent access while cleanup preserves external targets', async () => {
  const a = await createOwnedFileFixture('clicksec-owned-link-a-');
  const b = await createOwnedFileFixture('clicksec-owned-link-b-');
  try {
    await b.write(b.path('original'), 'original');
    await a.symlink(b.path('original'), a.path('file-link'));
    await a.symlink(b.directory, a.path('directory-link'));
    await expect(a.read(a.path('file-link'))).rejects.toThrow();
    await expect(a.write(a.path('file-link'), 'overwrite')).rejects.toThrow();
    await expect(a.chmod(a.path('file-link'), 0o777)).rejects.toThrow();
    await expect(
      a.mkdir(a.path('directory-link'), { recursive: true }),
    ).rejects.toThrow();
    await expect(
      a.write(a.path('directory-link/original'), 'overwrite'),
    ).rejects.toThrow();
    await a.close();
    expect(await b.read(b.path('original'))).toBe('original');
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it('keeps exclusive evidence children inside a validated owned parent', async () => {
  const parent = await createOwnedFileFixture('clicksec-evidence-parent-');
  const child = await createOwnedFileFixture('runtime-', {
    parentDirectory: parent.directory,
  });
  try {
    expect(child.directory.startsWith(`${parent.directory}/runtime-`)).toBe(
      true,
    );
    await child.write(child.path('identity.json'), '{}', { exclusive: true });
    await parent.symlink(child.directory, parent.path('linked-parent'));
    await expect(
      createOwnedFileFixture('runtime-', {
        parentDirectory: parent.path('linked-parent'),
      }),
    ).rejects.toThrow();
  } finally {
    await child.close();
    await parent.close();
  }
});
