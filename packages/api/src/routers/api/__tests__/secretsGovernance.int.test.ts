import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import Connection from '@/models/connection';
import { PipelineSecretModel } from '@/models/pipelineSecret';
import {
  CONNECTION_CREDENTIAL_SELECT,
  resolveConnectionPassword,
} from '@/services/connectionCredentials';
import { installConnectionCryptoFixture } from '@/testSupport/connectionCryptoFixture';
import { redactSecrets } from '@/utils/redactSecrets';

const SECRET = 'sup3r-s3cret-passw0rd-GOV04';

/**
 * GOV-04 cross-resource: secrets for connections, destinations and pipeline
 * credentials are stored and retrieved through one write-only path and are
 * never returned or rendered in plaintext.
 *
 * These source fixtures use fake crypto. Real shared rotation, estate migration
 * and operator acceptance remain separate required outcomes.
 */
describe('secrets governance (GOV-04)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];

  beforeAll(async () => {
    await installConnectionCryptoFixture();
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const createConnection = () =>
    agent
      .post('/connections')
      .send({
        name: 'Secret connection',
        host: 'http://localhost:8123',
        username: 'default',
        password: SECRET,
      })
      .expect(200);

  it('never returns a connection password from create, list or read', async () => {
    const created = await createConnection();
    expect(JSON.stringify(created.body)).not.toContain(SECRET);

    const list = await agent.get('/connections').expect(200);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);

    // The Connection stores an encrypted shared-store reference, not plaintext.
    const stored = await Connection.findOne({ team: team._id }).select(
      CONNECTION_CREDENTIAL_SELECT,
    );
    expect(stored?.password).toBeUndefined();
    expect(stored?.passwordSecret).toBeDefined();
    if (stored === null) throw new Error('Missing fixture connection');
    expect(await resolveConnectionPassword(team._id.toString(), stored)).toBe(
      SECRET,
    );
  });

  it('excludes the password by default at the persistence layer', async () => {
    await createConnection();
    // `select: false` means an ordinary read cannot leak it even if a caller
    // forgets to project.
    const withoutSelect = await Connection.findOne({ team: team._id }).lean();
    expect(withoutSelect).not.toHaveProperty('password');
  });

  it('does not echo a password back when a connection is updated', async () => {
    const created = await createConnection();
    const id = String(created.body.id ?? created.body._id);
    // ConnectionSchema (not the omit-id create variant) requires `id`.
    const updated = await agent
      .put(`/connections/${id}`)
      .send({
        id,
        name: 'Renamed',
        host: 'http://localhost:8123',
        username: 'default',
        password: `${SECRET}-rotated`,
      })
      .expect(200);
    expect(JSON.stringify(updated.body)).not.toContain(SECRET);
    expect(JSON.stringify(updated.body)).not.toContain('rotated');
  });

  it('keeps pipeline secret ciphertext unselected by default', async () => {
    // Phase 7a's keystore. Asserted at the persistence layer, which is where
    // the guarantee lives: `select: false` means a caller that forgets to
    // project cannot leak the material.
    await PipelineSecretModel.create({
      team: team._id,
      name: 'destination-token',
      ciphertext: Buffer.from('cipher-material-GOV04'),
      keyId: 'k1',
      version: 1,
    });
    const read = await PipelineSecretModel.findOne({ team: team._id }).lean();
    expect(read).not.toHaveProperty('ciphertext');
    expect(JSON.stringify(read)).not.toContain('cipher-material-GOV04');

    // It is still retrievable through the explicit, deliberate path.
    const explicit = await PipelineSecretModel.findOne({ team: team._id })
      .select('+ciphertext')
      .lean();
    expect(explicit!.ciphertext.toString()).toBe('cipher-material-GOV04');
  });

  it('redacts secret-shaped material from strings bound for logs', () => {
    // The shared redaction path used before anything reaches a log sink.
    const line = `connecting with password=${SECRET} and token=abcd1234efgh5678`;
    const redacted = redactSecrets(line);
    expect(redacted).not.toContain(SECRET);
  });

  it('does not leak another tenant’s connection secret', async () => {
    await createConnection();
    const foreignTeam = new mongoose.Types.ObjectId();
    await Connection.create({
      team: foreignTeam,
      name: 'Theirs',
      host: 'http://localhost:8123',
      username: 'default',
      password: 'their-secret-value',
    });
    const list = await agent.get('/connections').expect(200);
    const body = JSON.stringify(list.body);
    expect(body).not.toContain('their-secret-value');
    expect(body).not.toContain('Theirs');
  });
});
