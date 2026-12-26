import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { fingerprintAgeRecipient } from '@/pipelines/bundleSchema';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';
import {
  FakeBundleAgeCrypto,
  generateBundleIdentity,
} from '@/routers/api/__tests__/pipelineBundleTestUtils';

const keyFileFs = Object.freeze({ readFile, writeFile });

describe('public pipeline promotion identity', () => {
  const server = getServer();
  let keyRoot = '';
  let keys: LocalPipelineKeyStore;

  beforeAll(async () => {
    keyRoot = await mkdtemp(path.join(tmpdir(), 'clicksec-bundle-identity-'));
    keys = new LocalPipelineKeyStore({
      rootDir: keyRoot,
      generateAgeIdentity: generateBundleIdentity,
    });
    await keys.initialize();
    const age = new FakeBundleAgeCrypto();
    setPipelineCryptoRuntimeForTests({ age, keys, secretMemory: age });
    await server.start();
    await DeploymentIdentityModel.init();
  });

  afterAll(async () => {
    await server.stop();
    await rm(keyRoot, { recursive: true, force: true });
  });

  afterEach(async () => server.clearDBs());

  it('requires authentication and creates one stable target identity with public keys only', async () => {
    await getAgent(server).get('/pipelines/bundles/identity').expect(401);
    expect(await DeploymentIdentityModel.countDocuments()).toBe(0);

    const { agent } = await getLoggedInAgent(server);
    const [first, concurrent] = await Promise.all([
      agent
        .get('/pipelines/bundles/identity')
        .expect('Cache-Control', 'no-store')
        .expect(200),
      agent
        .get('/pipelines/bundles/identity')
        .expect('Cache-Control', 'no-store')
        .expect(200),
    ]);
    const recipient = await keys.getActiveRecipient();
    const signer = await keys.getActiveSigner();
    const recipientPublic = (
      await keyFileFs.readFile(recipient.publicPath, 'utf8')
    ).trim();
    const signerPublic = (
      await keys.readActiveSignerPublicKey(signer.id)
    ).toString('base64url');

    expect(first.body).toEqual({
      deploymentId: expect.any(String),
      recipient: {
        keyId: recipient.id,
        value: recipientPublic,
        fingerprint: recipient.fingerprint,
      },
      signer: {
        keyId: signer.id,
        publicKey: signerPublic,
        fingerprint: signer.fingerprint,
      },
    });
    expect(concurrent.body).toEqual(first.body);
    expect(await DeploymentIdentityModel.countDocuments()).toBe(1);
    expect(fingerprintAgeRecipient(first.body.recipient.value)).toBe(
      first.body.recipient.fingerprint,
    );
    await agent
      .post('/pipelines/bundles/trust')
      .send({
        sourceDeploymentId: first.body.deploymentId,
        signerKeyId: first.body.signer.keyId,
        signerFingerprint: first.body.signer.fingerprint,
        signerPublicKey: first.body.signer.publicKey,
        state: 'active',
      })
      .expect(201);
    expect(JSON.stringify(first.body)).not.toMatch(
      /private(File|Path|Key)|AGE-SECRET-KEY-1/,
    );
  });

  it.each(['recipient', 'signer'] as const)(
    'refuses a mismatched public %s before creating an identity',
    async kind => {
      const { agent } = await getLoggedInAgent(server);
      const key =
        kind === 'recipient'
          ? await keys.getActiveRecipient()
          : await keys.getActiveSigner();
      const original = await keyFileFs.readFile(key.publicPath);
      try {
        await keyFileFs.writeFile(
          key.publicPath,
          kind === 'recipient' ? 'age1invalid-public-value\n' : 'invalid-der',
        );
        const failure = await agent
          .get('/pipelines/bundles/identity')
          .expect(500);
        expect(JSON.stringify(failure.body)).not.toContain(keyRoot);
        expect(await DeploymentIdentityModel.countDocuments()).toBe(0);
      } finally {
        await keyFileFs.writeFile(key.publicPath, original);
      }
    },
  );
});
