import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';
import {
  getClicksecManagedWriterBinding,
  isClicksecManagedWriterConfigured,
  ManagedWriterBindingError,
} from '@/services/clicksecManagedWriterBinding';

const teamA = '507f1f77bcf86cd799439011';
const teamB = '507f1f77bcf86cd799439012';
let directory: string;
let bindingFile: string;

const binding = (overrides: Record<string, unknown> = {}) => ({
  teamId: teamA,
  database: 'clicksec_a',
  endpoint: 'tcp://127.0.0.1:9000?dial_timeout=10s',
  username: 'writer_a',
  password: 'writer-secret-a',
  ...overrides,
});

const writeBindings = (teams: unknown) =>
  writeConfinedFile(
    directory,
    bindingFile,
    JSON.stringify({ version: 1, teams }),
  );

beforeEach(() => {
  directory = mkdtempSync(join('/tmp', 'clicksec-managed-writer-'));
  bindingFile = join(directory, 'bindings.json');
  process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'true';
  process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = bindingFile;
});

afterEach(() => {
  delete process.env.CLICKSEC_MANAGED_WRITER_ENABLED;
  delete process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
  rmSync(directory, { recursive: true, force: true });
});

it('resolves only the authenticated team from a private operator file', async () => {
  await writeBindings([binding()]);
  await expect(getClicksecManagedWriterBinding(teamA)).resolves.toEqual(
    binding(),
  );
  await expect(getClicksecManagedWriterBinding(teamB)).rejects.toThrow(
    ManagedWriterBindingError,
  );
});

it('fails closed on partial mode, missing team, bad permissions and symlinks', async () => {
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
  await writeBindings([binding()]);
  execFileSync('chmod', ['0640', bindingFile]);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
  await writeBindings([binding()]);
  execFileSync('chmod', ['0600', bindingFile]);
  const link = join(directory, 'alias.json');
  execFileSync('ln', ['-s', bindingFile, link]);
  process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = link;
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
});

it('rejects unsafe identities and duplicate storage assignments', async () => {
  for (const override of [
    { database: 'clicksec_a; DROP DATABASE clicksec_b' },
    { endpoint: 'http://127.0.0.1:8123' },
    { endpoint: 'tcp://user:secret@127.0.0.1:9000' },
    { endpoint: 'tcp://127.0.0.1:9000/path' },
    { endpoint: 'tcp://127.0.0.1:9000?username=foreign' },
    { endpoint: 'tcp://127.0.0.1:9000?PASSWORD=foreign' },
    { endpoint: 'tcp://127.0.0.1:9000?database=foreign' },
    { username: '' },
    { password: '' },
  ]) {
    await writeBindings([binding(override)]);
    await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
      ManagedWriterBindingError,
    );
  }

  await writeBindings([
    binding(),
    binding({ teamId: teamB, username: 'writer_b' }),
  ]);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
  await writeBindings([
    binding(),
    binding({ teamId: teamB, database: 'clicksec_b' }),
  ]);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
  await writeBindings([
    binding(),
    binding({
      teamId: teamB,
      endpoint: 'tcp://127.0.0.1:9000?dial_timeout=5s',
      username: 'writer_b',
    }),
  ]);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
  await writeBindings([
    binding({ endpoint: 'tcp://CH-A.:9000' }),
    binding({
      teamId: teamB,
      database: 'clicksec_b',
      endpoint: 'tcp://ch-a:9000',
    }),
  ]);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
});

it('rereads rotations and preserves generic mode only when fully unset', async () => {
  await writeBindings([binding()]);
  await expect(getClicksecManagedWriterBinding(teamA)).resolves.toMatchObject({
    password: 'writer-secret-a',
  });
  await writeBindings([binding({ password: 'writer-secret-a-rotated' })]);
  await expect(getClicksecManagedWriterBinding(teamA)).resolves.toMatchObject({
    password: 'writer-secret-a-rotated',
  });

  delete process.env.CLICKSEC_MANAGED_WRITER_ENABLED;
  delete process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
  expect(isClicksecManagedWriterConfigured()).toBe(false);
  await expect(getClicksecManagedWriterBinding(teamA)).resolves.toBeUndefined();
  process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'false';
  expect(isClicksecManagedWriterConfigured()).toBe(true);
  await expect(getClicksecManagedWriterBinding(teamA)).rejects.toThrow(
    ManagedWriterBindingError,
  );
});
