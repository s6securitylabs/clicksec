import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  getClicksecManagedReadBinding,
  isClicksecManagedReadConfigured,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

const teamA = '507f1f77bcf86cd799439011';
const teamB = '507f1f77bcf86cd799439012';
const connectionA = '507f1f77bcf86cd799439021';
let directory: string;
let bindingFile: string;

const writeBindings = (teams: unknown) => {
  writeFileSync(bindingFile, JSON.stringify({ version: 1, teams }), {
    mode: 0o600,
  });
  chmodSync(bindingFile, 0o600);
};

beforeEach(() => {
  directory = mkdtempSync(join('/tmp', 'clicksec-managed-read-'));
  bindingFile = join(directory, 'bindings.json');
  process.env.CLICKSEC_MANAGED_READ_ENABLED = 'true';
  process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE = bindingFile;
});

afterEach(() => {
  delete process.env.CLICKSEC_MANAGED_READ_ENABLED;
  delete process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  rmSync(directory, { recursive: true, force: true });
});

it('resolves only the authenticated team from a private operator file', async () => {
  writeBindings([
    {
      teamId: teamA,
      connectionId: connectionA,
      database: 'clicksec_a',
      host: 'http://127.0.0.1:8123',
      username: 'reader_a',
      password: 'reader-secret-a',
    },
  ]);
  await expect(getClicksecManagedReadBinding(teamA)).resolves.toMatchObject({
    database: 'clicksec_a',
    username: 'reader_a',
  });
  await expect(getClicksecManagedReadBinding(teamB)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('fails closed on missing, public, malformed or duplicate binding files', async () => {
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  writeBindings([]);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  writeBindings([
    {
      teamId: teamA,
      connectionId: connectionA,
      database: 'clicksec_a',
      host: 'http://127.0.0.1:8123',
      username: 'reader_a',
      password: 'reader-secret-a',
    },
  ]);
  await expect(getClicksecManagedReadBinding(teamA)).resolves.toMatchObject({
    database: 'clicksec_a',
  });
  for (const mode of [0o644, 0o640, 0o604]) {
    chmodSync(bindingFile, mode);
    await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
      ManagedReadBindingError,
    );
  }
  writeBindings([
    {
      teamId: teamA,
      connectionId: connectionA,
      database: 'clicksec_a',
      host: 'http://127.0.0.1:8123',
      username: 'reader_a',
      password: 'reader-secret-a',
    },
    {
      teamId: teamA,
      connectionId: '507f1f77bcf86cd799439022',
      database: 'clicksec_b',
      host: 'http://127.0.0.1:8123',
      username: 'reader_b',
      password: 'reader-secret-b',
    },
  ]);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('rejects unsafe host, database and empty reader identity', async () => {
  for (const override of [
    { host: 'http://user:pass@127.0.0.1:8123' },
    { host: 'http://127.0.0.1:8123/other' },
    { database: 'clicksec_a; DROP DATABASE clicksec_b' },
    { username: '' },
  ]) {
    writeBindings([
      {
        teamId: teamA,
        connectionId: connectionA,
        database: 'clicksec_a',
        host: 'http://127.0.0.1:8123',
        username: 'reader_a',
        password: 'reader-secret-a',
        ...override,
      },
    ]);
    await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
      ManagedReadBindingError,
    );
  }
});

it('rejects a binding in a writable parent directory', async () => {
  writeBindings([
    {
      teamId: teamA,
      connectionId: connectionA,
      database: 'clicksec_a',
      host: 'http://127.0.0.1:8123',
      username: 'reader_a',
      password: 'reader-secret-a',
    },
  ]);
  chmodSync(directory, 0o777);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('rejects two teams mapped to the same database or reader identity', async () => {
  const first = {
    teamId: teamA,
    connectionId: connectionA,
    database: 'clicksec_a',
    host: 'http://127.0.0.1:8123',
    username: 'reader_a',
    password: 'reader-secret-a',
  };
  const second = {
    ...first,
    teamId: teamB,
    connectionId: '507f1f77bcf86cd799439022',
  };
  writeBindings([first, { ...second, username: 'reader_b' }]);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  writeBindings([first, { ...second, database: 'clicksec_b' }]);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  writeBindings([
    first,
    {
      ...second,
      connectionId: connectionA,
      database: 'clicksec_b',
      username: 'reader_b',
    },
  ]);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('rejects empty and oversized private files', async () => {
  writeFileSync(bindingFile, '', { mode: 0o600 });
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  writeFileSync(
    bindingFile,
    JSON.stringify({
      version: 1,
      teams: [
        {
          teamId: teamA,
          connectionId: connectionA,
          database: 'clicksec_a',
          host: 'http://127.0.0.1:8123',
          username: 'reader_a',
          password: 'reader-secret-a',
        },
      ],
    }) + ' '.repeat(1024 * 1024),
  );
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('preserves generic mode only when both settings are unset', async () => {
  delete process.env.CLICKSEC_MANAGED_READ_ENABLED;
  delete process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  expect(isClicksecManagedReadConfigured()).toBe(false);
  await expect(getClicksecManagedReadBinding(teamA)).resolves.toBeUndefined();
  process.env.CLICKSEC_MANAGED_READ_ENABLED = 'true';
  expect(isClicksecManagedReadConfigured()).toBe(true);
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});

it('rejects a symlinked file and an explicitly false managed mode', async () => {
  writeBindings([
    {
      teamId: teamA,
      connectionId: connectionA,
      database: 'clicksec_a',
      host: 'http://127.0.0.1:8123',
      username: 'reader_a',
      password: 'reader-secret-a',
    },
  ]);
  const link = join(directory, 'alias.json');
  symlinkSync(bindingFile, link);
  process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE = link;
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
  process.env.CLICKSEC_MANAGED_READ_ENABLED = 'false';
  await expect(getClicksecManagedReadBinding(teamA)).rejects.toThrow(
    ManagedReadBindingError,
  );
});
