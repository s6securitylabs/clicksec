import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  createClicksecPrivateWorkspace,
  prepareClicksecPrivateBindingLock,
  readClicksecOwnedSchemaFile,
  readClicksecPrivateBindingFile,
} from '@/services/clicksecPrivateBindingFile';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

it('refuses symlink and writable schema sources and never blocks opening a FIFO', async () => {
  const fixture = await createOwnedFileFixture('clicksec-schema-boundary-');
  try {
    const schema = fixture.path('schema.sql');
    await fixture.write(schema, 'CREATE TABLE trusted');
    expect(await readClicksecOwnedSchemaFile(schema)).toBe(
      'CREATE TABLE trusted',
    );
    const link = fixture.path('schema-link.sql');
    await fixture.symlink(schema, link);
    await expect(readClicksecOwnedSchemaFile(link)).rejects.toThrow();
    await fixture.chmod(schema, 0o666);
    await expect(readClicksecOwnedSchemaFile(schema)).rejects.toThrow();
    const fifo = fixture.path('schema-fifo');
    await promisify(execFile)('/usr/bin/mkfifo', [fifo]);
    await expect(readClicksecOwnedSchemaFile(fifo)).rejects.toThrow(
      'Unsafe managed schema',
    );
  } finally {
    await fixture.close();
  }
});

it('keeps private registry locks owned and refuses a symlink target', async () => {
  const fixture = await createOwnedFileFixture('clicksec-lock-boundary-');
  try {
    const registry = fixture.path('registry.json');
    const lock = await prepareClicksecPrivateBindingLock(registry);
    expect((await fixture.stat(lock)).mode & 0o777).toBe(0o600);
    await fixture.chmod(lock, 0o644);
    await expect(prepareClicksecPrivateBindingLock(registry)).rejects.toThrow(
      'Unsafe registry lock',
    );
    const other = fixture.path('other.json');
    await fixture.symlink(lock, `${other}.lock`);
    await expect(prepareClicksecPrivateBindingLock(other)).rejects.toThrow();
  } finally {
    await fixture.close();
  }
});

it('confines ephemeral private operations to exclusive bounded workspace leaves', async () => {
  const workspace = await createClicksecPrivateWorkspace();
  try {
    expect(() => workspace.path('../escape')).toThrow();
    await workspace.write('private.pem', 'private bytes');
    expect(
      await readClicksecPrivateBindingFile(workspace.path('private.pem')),
    ).toBe('private bytes');
    await expect(
      workspace.write('private.pem', 'overwrite'),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(
      workspace.write('large.pem', Buffer.alloc(1024 * 1024 + 1)),
    ).rejects.toThrow('bound');
    expect(
      await readClicksecPrivateBindingFile(workspace.path('private.pem')),
    ).toBe('private bytes');
  } finally {
    await workspace.close();
  }
});
