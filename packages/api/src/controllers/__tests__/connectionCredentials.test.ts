import mongoose from 'mongoose';

import {
  createConnection,
  getConnectionById,
  updateConnection,
} from '@/controllers/connection';
import {
  deletePipelineSecret,
  listPipelineSecrets,
  replacePipelineSecret,
} from '@/controllers/pipelineSecrets';
import type { IConnection } from '@/models/connection';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import { resolveConnectionPassword } from '@/services/connectionCredentials';

const mockConnectionRows: Record<string, unknown>[] = [];
const mockSecretRows: Record<string, unknown>[] = [];
const mockPlaintexts: Buffer[] = [];
const mockEvents: string[] = [];
const mockFaults = { loseCAS: false, secretACK: false, decrypt: false };
let mockDecryptions = 0;
const mockKey = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'recipient',
  state: 'active',
  revokedAt: undefined as string | undefined,
  publicPath: '/unit/recipient.pub',
  privatePath: '/unit/recipient.key',
};

function mockMatches(
  row: Record<string, unknown>,
  filter: Record<string, unknown>,
) {
  return Object.entries(filter).every(([field, value]) => {
    if (value !== null && typeof value === 'object' && '$exists' in value) {
      return (row[field] !== undefined) === value.$exists;
    }
    return String(row[field]) === String(value);
  });
}

function mockQuery<T>(read: () => T) {
  const query = {
    select: () => query,
    maxTimeMS: () => query,
    sort: () => query,
    exec: async () => read(),
    then: (
      resolve: (value: T) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve().then(read).then(resolve, reject),
  };
  return query;
}

function mockUpdate(
  rows: Record<string, unknown>[],
  filter: Record<string, unknown>,
  update: Record<string, Record<string, unknown>>,
) {
  const row = rows.find(value => mockMatches(value, filter));
  if (row === undefined || mockFaults.loseCAS) return null;
  Object.assign(row, update.$set ?? {});
  for (const field of Object.keys(update.$unset ?? {})) delete row[field];
  for (const [field, increment] of Object.entries(update.$inc ?? {})) {
    if (typeof increment !== 'number')
      throw new Error('invalid unit increment');
    row[field] = Number(row[field] ?? 0) + increment;
  }
  return row;
}

// Storage reads a Mongoose document, so a row has to copy itself like one.
const mockDocument = (row: Record<string, unknown>) =>
  Object.defineProperty(row, 'toObject', {
    configurable: true,
    value: () => ({ ...row }),
  });

jest.mock('@/models/connection', () => ({
  __esModule: true,
  default: {
    create: jest.fn(
      async (input: Record<string, unknown> | Record<string, unknown>[]) => {
        const values = Array.isArray(input) ? input : [input];
        const rows = values.map(value => mockDocument({ ...value, __v: 0 }));
        mockConnectionRows.push(...rows);
        mockEvents.push('connection-pointer');
        return Array.isArray(input) ? rows : rows[0];
      },
    ),
    findOne: jest.fn((filter: Record<string, unknown>) =>
      mockQuery(() => {
        const row = mockConnectionRows.find(row => mockMatches(row, filter));
        return row ? mockDocument(row) : null;
      }),
    ),
    findOneAndUpdate: jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) =>
        mockQuery(() => {
          mockEvents.push('connection-pointer');
          return mockUpdate(mockConnectionRows, filter, update);
        }),
    ),
  },
}));

jest.mock('@/models/pipelineSecret', () => ({
  PipelineSecretModel: {
    create: jest.fn(
      async (input: Record<string, unknown> | Record<string, unknown>[]) => {
        const values = Array.isArray(input) ? input : [input];
        const rows = values.map(value => ({
          ...value,
          ciphertext: Buffer.isBuffer(value.ciphertext)
            ? Buffer.from(value.ciphertext)
            : value.ciphertext,
        }));
        mockSecretRows.push(...rows);
        if (mockFaults.secretACK)
          throw new Error('database URI and credential must remain private');
        mockEvents.push('secret-ack');
        return Array.isArray(input) ? rows : rows[0];
      },
    ),
    findOne: jest.fn((filter: Record<string, unknown>) =>
      mockQuery(
        () => mockSecretRows.find(row => mockMatches(row, filter)) ?? null,
      ),
    ),
    find: jest.fn((filter: Record<string, unknown>) =>
      mockQuery(() => mockSecretRows.filter(row => mockMatches(row, filter))),
    ),
    findOneAndUpdate: jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => mockQuery(() => mockUpdate(mockSecretRows, filter, update)),
    ),
    findOneAndDelete: jest.fn((filter: Record<string, unknown>) =>
      mockQuery(() => {
        const index = mockSecretRows.findIndex(row => mockMatches(row, filter));
        return index < 0 ? null : mockSecretRows.splice(index, 1)[0];
      }),
    ),
  },
}));

jest.mock('@/pipelines/secrets', () => ({
  getPipelineCryptoRuntime: () => ({
    keys: {
      getActiveRecipient: async () => mockKey,
      getKey: async () => mockKey,
    },
    age: {
      encrypt: async (value: Buffer) => {
        mockEvents.push('encrypt');
        mockPlaintexts.push(value);
        return Buffer.from(`unit:${value.toString('base64')}`);
      },
      decrypt: async (value: Buffer) => {
        mockDecryptions++;
        await new Promise(resolve => setImmediate(resolve));
        if (mockFaults.decrypt) throw new Error('busy');
        const output = Buffer.from(value.toString().slice(5), 'base64');
        mockPlaintexts.push(output);
        return output;
      },
    },
  }),
  isValidSecretId: (id: string) => mongoose.Types.ObjectId.isValid(id),
  withPipelineSecretMutation: async (operation: () => Promise<unknown>) =>
    operation(),
}));

const mockInput = (
  team: mongoose.Types.ObjectId,
  password = 'unit-password',
) => ({
  team,
  name: 'unit connection',
  host: 'https://unit.invalid',
  username: 'unit-reader',
  password,
});
const mockConnection = (row: Record<string, unknown>) =>
  row as unknown as IConnection;

async function mockCreated() {
  const team = new mongoose.Types.ObjectId();
  await createConnection(team.toHexString(), mockInput(team));
  const row = mockConnectionRows[0];
  if (row === undefined) throw new Error('missing unit connection');
  return { team, row, id: String(row._id) };
}

describe('Connection managed credential persistence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnectionRows.splice(0);
    mockSecretRows.splice(0);
    mockPlaintexts.splice(0);
    mockEvents.splice(0);
    mockFaults.loseCAS = false;
    mockFaults.secretACK = false;
    mockFaults.decrypt = false;
    mockDecryptions = 0;
    mockKey.state = 'active';
    mockKey.revokedAt = undefined;
  });
  it('stores a nonempty password only as a managed encrypted secret reference', async () => {
    const team = new mongoose.Types.ObjectId();
    await createConnection(team.toHexString(), {
      name: 'unit connection',
      host: 'https://unit.invalid',
      username: 'unit-reader',
      password: 'nonsecret-unit-credential-marker',
    });

    expect(mockConnectionRows).toHaveLength(1);
    expect(mockConnectionRows[0]?.password).toBeUndefined();
    expect(mockConnectionRows[0]?.passwordSecret).toBeDefined();
    expect(PipelineSecretModel.create).toHaveBeenCalledTimes(1);
    expect(mockEvents).toEqual(['encrypt', 'secret-ack', 'connection-pointer']);
  });

  it('decrypts once for many queries at the same time, and again later', async () => {
    const { team, row } = await mockCreated();
    const ask = () =>
      resolveConnectionPassword(team.toHexString(), mockConnection(row));
    const passwords = await Promise.all(Array.from({ length: 135 }, ask));
    expect(new Set(passwords)).toEqual(new Set(['unit-password']));
    expect(mockDecryptions).toBe(1);

    // Neither the password nor an error is kept.
    mockFaults.decrypt = true;
    await expect(ask()).rejects.toThrow('ConnectionCredentialUnavailable');
    mockFaults.decrypt = false;
    await expect(ask()).resolves.toBe('unit-password');
    expect(mockDecryptions).toBe(3);

    // Another team does not get the password while it is being decrypted.
    const own = ask();
    await expect(
      resolveConnectionPassword(
        new mongoose.Types.ObjectId().toHexString(),
        mockConnection(row),
      ),
    ).rejects.toThrow('ConnectionCredentialUnavailable');
    await own;
  });

  it('keeps two connections apart while both are being decrypted', async () => {
    const team = new mongoose.Types.ObjectId();
    for (const password of ['first', 'second'])
      await createConnection(team.toHexString(), mockInput(team, password));
    const passwords = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        resolveConnectionPassword(
          team.toHexString(),
          mockConnection(mockConnectionRows[i % 2] ?? {}),
        ),
      ),
    );
    expect(passwords).toEqual(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? 'second' : 'first')),
    );
    expect(mockDecryptions).toBe(2);
  });

  it('uses a changed password at once, also while the old one is being decrypted', async () => {
    const { team, row } = await mockCreated();
    const ask = () =>
      resolveConnectionPassword(team.toHexString(), mockConnection(row));
    const before = ask();
    const secret = mockSecretRows[0];
    if (secret === undefined) throw new Error('missing unit secret');
    await Promise.resolve();
    while (mockDecryptions === 0) await Promise.resolve();
    secret.ciphertext = Buffer.from(
      `unit:${Buffer.from('changed').toString('base64')}`,
    );
    await expect(ask()).resolves.toBe('changed');
    await expect(before).resolves.toBe('unit-password');
  });

  it('refuses a key that was withdrawn while the password is being decrypted', async () => {
    const { team, row } = await mockCreated();
    const ask = () =>
      resolveConnectionPassword(team.toHexString(), mockConnection(row));
    const before = ask();
    while (mockDecryptions === 0) await Promise.resolve();
    mockKey.state = 'revoked';
    await expect(ask()).rejects.toThrow('ConnectionCredentialUnavailable');
    await before;
  });

  it('resolves an owned secret independently from wrapping version and zeros buffers', async () => {
    const { team, row } = await mockCreated();
    const secret = mockSecretRows[0];
    if (secret === undefined) throw new Error('missing unit secret');
    secret.version = 7;
    expect(
      await resolveConnectionPassword(team.toHexString(), mockConnection(row)),
    ).toBe('unit-password');
    expect(
      mockPlaintexts.every(value => value.equals(Buffer.alloc(value.length))),
    ).toBe(true);
  });

  it('acknowledges the encrypted row before switching an existing legacy password', async () => {
    const team = new mongoose.Types.ObjectId();
    const id = new mongoose.Types.ObjectId();
    const row = { ...mockInput(team, 'legacy-unit'), _id: id, __v: 0 };
    mockConnectionRows.push(row);
    await updateConnection(
      String(team),
      String(id),
      mockInput(team, 'replacement-unit'),
    );
    expect(mockConnectionRows[0]?.password).toBeUndefined();
    expect(mockConnectionRows[0]?.credentialRevision).toBe(1);
    expect(
      await resolveConnectionPassword(String(team), mockConnection(row)),
    ).toBe('replacement-unit');
    expect(mockSecretRows).toHaveLength(1);
  });

  it('retains acknowledged encrypted orphans on CAS loss without retry', async () => {
    const { team, row, id } = await mockCreated();
    const prior = row.passwordSecret;
    mockFaults.loseCAS = true;
    await expect(
      updateConnection(String(team), id, mockInput(team, 'replacement')),
    ).rejects.toMatchObject({ code: 'ConnectionCredentialConflict' });
    expect(row.passwordSecret).toBe(prior);
    expect(mockSecretRows).toHaveLength(2);
    expect(PipelineSecretModel.create).toHaveBeenCalledTimes(2);
  });

  it('retains unknown encrypted writes and never installs their reference', async () => {
    const team = new mongoose.Types.ObjectId();
    mockFaults.secretACK = true;
    await expect(
      createConnection(String(team), mockInput(team)),
    ).rejects.toThrow('ConnectionCredentialUnavailable');
    expect(mockSecretRows).toHaveLength(1);
    expect(mockConnectionRows).toHaveLength(0);
    expect(PipelineSecretModel.create).toHaveBeenCalledTimes(1);
  });

  it('preserves managed references for empty or omitted PUT passwords', async () => {
    const { team, row, id } = await mockCreated();
    const prior = row.passwordSecret;
    await updateConnection(String(team), id, mockInput(team, ''));
    const { password: _password, ...omitted } = mockInput(team);
    await updateConnection(String(team), id, omitted);
    expect(row.passwordSecret).toBe(prior);
    expect(row.credentialRevision).toBe(1);
    expect(mockSecretRows).toHaveLength(1);
  });

  it('keeps empty POST and plaintext-only legacy reads during transition', async () => {
    const team = new mongoose.Types.ObjectId();
    await createConnection(String(team), mockInput(team, ''));
    const row = mockConnectionRows[0];
    if (row === undefined) throw new Error('missing unit row');
    expect(
      await resolveConnectionPassword(String(team), mockConnection(row)),
    ).toBe('');
    row.password = 'legacy-unit';
    delete row.credentialRevision;
    expect(
      await resolveConnectionPassword(String(team), mockConnection(row)),
    ).toBe('legacy-unit');
    await updateConnection(String(team), String(row._id), mockInput(team, ''));
    expect(row.password).toBe('legacy-unit');
    expect(mockSecretRows).toHaveLength(0);
  });

  it.each([
    'team',
    'owner',
    'revision',
    'missing',
    'malformed',
    'revoked',
    'revived',
  ])('refuses %s credential state without plaintext fallback', async fault => {
    const { team, row } = await mockCreated();
    row.password = 'forbidden-fallback-marker';
    const secret = mockSecretRows[0];
    if (secret === undefined) throw new Error('missing unit secret');
    if (fault === 'team') row.team = new mongoose.Types.ObjectId();
    if (fault === 'owner')
      secret.owner = {
        kind: 'connection-password',
        connectionId: new mongoose.Types.ObjectId(),
        credentialRevision: 1,
      };
    if (fault === 'revision') row.credentialRevision = 2;
    if (fault === 'missing') mockSecretRows.splice(0);
    if (fault === 'malformed') row.passwordSecret = 'malformed-reference';
    if (fault === 'revoked') mockKey.state = 'revoked';
    if (fault === 'revived') mockKey.revokedAt = '2026-10-08T00:00:00Z';
    await expect(
      resolveConnectionPassword(String(team), mockConnection(row)),
    ).rejects.toThrow('ConnectionCredentialUnavailable');
  });

  it('resolves only requested private reads through the shared getter', async () => {
    const { team, id } = await mockCreated();
    const ordinary = await getConnectionById(String(team), id, false);
    expect(ordinary?.password).toBe('');
    expect(mockPlaintexts).toHaveLength(1);
    const resolved = await getConnectionById(String(team), id, true);
    expect(resolved?.password).toBe('unit-password');
    expect(resolved).not.toHaveProperty('passwordSecret');
    expect(resolved).not.toHaveProperty('credentialRevision');
    expect(mockPlaintexts).toHaveLength(2);
  });

  it('strips private input fields instead of adopting a client credential reference', async () => {
    const team = new mongoose.Types.ObjectId();
    await createConnection(String(team), {
      ...mockInput(team),
      passwordSecret: new mongoose.Types.ObjectId(),
      credentialRevision: 777,
      __v: 777,
    } as Parameters<typeof createConnection>[1]);
    expect(mockConnectionRows[0]?.credentialRevision).toBe(1);
    expect(mockConnectionRows[0]?.__v).toBe(0);
    expect(String(mockConnectionRows[0]?.passwordSecret)).toBe(
      String(mockSecretRows[0]?._id),
    );
  });

  it('redacts selected/new documents and preserves malformed references during real hydration', async () => {
    const RealConnection = jest.requireActual<
      typeof import('@/models/connection')
    >('@/models/connection').default;
    const team = new mongoose.Types.ObjectId();
    const id = new mongoose.Types.ObjectId();
    const selected = RealConnection.hydrate({
      ...mockInput(team, 'legacy-fallback'),
      _id: id,
      passwordSecret: 'malformed-reference',
      credentialRevision: 1,
    });
    expect(selected.passwordSecret).toBe('malformed-reference');
    await expect(
      resolveConnectionPassword(String(team), selected),
    ).rejects.toThrow('ConnectionCredentialUnavailable');
    for (const result of [
      selected.toJSON(),
      selected.toObject(),
      new RealConnection({
        ...mockInput(team),
        passwordSecret: id,
        credentialRevision: 1,
      }).toJSON(),
    ]) {
      expect(result).not.toHaveProperty('password');
      expect(result).not.toHaveProperty('passwordSecret');
      expect(result).not.toHaveProperty('credentialRevision');
    }
  });

  it('excludes Connection-owned secrets from generic list, replacement and deletion', async () => {
    const { team } = await mockCreated();
    const secret = mockSecretRows[0];
    if (secret === undefined) throw new Error('missing unit secret');
    expect(await listPipelineSecrets(String(team))).toEqual([]);
    expect(
      await replacePipelineSecret(String(team), String(secret._id), {
        value: 'forbidden generic replacement',
      }),
    ).toBeNull();
    expect(await deletePipelineSecret(String(team), String(secret._id))).toBe(
      false,
    );
    expect(mockSecretRows).toHaveLength(1);
  });
});
