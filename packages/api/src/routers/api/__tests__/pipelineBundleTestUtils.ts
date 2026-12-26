import { getAgent, type getServer } from '@/fixtures';
import User from '@/models/user';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import type { GeneratedAgeIdentity } from '@/pipelines/keys';
import type {
  SecretMemoryRequest,
  SecretMemoryResult,
} from '@/pipelines/secretMemoryProtocol';

export const SECRET_VALUE = 'CLICKSEC-07A04-MANAGED-SECRET-PLAINTEXT-CANARY';
export const TARGET_RECIPIENT =
  'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6';
export const TARGET_DEPLOYMENT = '77777777-7777-4777-8777-777777777777';

export class FakeBundleAgeCrypto {
  decrypted: Buffer[] = [];

  async encrypt(input: Buffer): Promise<Buffer> {
    return Buffer.from(input.map(byte => byte ^ 0x5a));
  }

  async decrypt(input: Buffer): Promise<Buffer> {
    const plaintext = Buffer.from(input.map(byte => byte ^ 0x5a));
    this.decrypted.push(plaintext);
    return plaintext;
  }

  async encryptToRecipient(input: Buffer, recipient: string): Promise<Buffer> {
    expect(recipient).toBe(TARGET_RECIPIENT);
    return Buffer.concat([Buffer.from('age-fake\0'), Buffer.from(input)]);
  }

  decryptBundle(input: Buffer): Buffer {
    return input.subarray(Buffer.from('age-fake\0').byteLength);
  }

  async run(request: SecretMemoryRequest): Promise<SecretMemoryResult> {
    if (request.operation !== 'export') throw new Error('unexpected import');
    const plaintexts: Buffer[] = [];
    try {
      const managedSecrets = [] as Array<{
        referenceName: string;
        name: string;
        version: number;
        value: string;
      }>;
      for (const secret of request.secrets) {
        const plaintext = await this.decrypt(secret.ciphertext);
        plaintexts.push(plaintext);
        managedSecrets.push({
          referenceName: secret.referenceName,
          name: secret.name,
          version: secret.version,
          value: plaintext.toString('base64url'),
        });
      }
      const inner = await canonicalizePipelineJson(
        Buffer.from(
          JSON.stringify({
            version: 1,
            pipeline: request.pipeline,
            managedSecrets,
          }),
        ),
      );
      try {
        return {
          operation: 'export',
          ciphertext: await this.encryptToRecipient(
            inner,
            request.targetRecipient,
          ),
        };
      } finally {
        inner.fill(0);
      }
    } finally {
      plaintexts.forEach(value => value.fill(0));
    }
  }
}

export const generateBundleIdentity =
  async (): Promise<GeneratedAgeIdentity> => ({
    identity: Buffer.from('AGE-SECRET-KEY-1-07A04-TEST'),
    recipient: 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsad0u4',
  });

export const pipelineDefinition = (name: string, envName: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'gateway' },
  sources: [
    {
      name: 'kafka-in',
      kind: 'kafka',
      brokers: ['broker.internal:9092'],
      topic: 'security-events',
      sasl: {
        mechanism: 'scram_sha_256',
        username: 'collector',
        password: { secretRef: { kind: 'env', name: envName } },
      },
    },
  ],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'kafka-in', to: 'gateway' }],
  destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
});

export const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = `bundle-${teamId}@example.test`;
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') throw new Error('register unavailable');
  await Reflect.apply(register, User, [
    new User({ email, name: 'Bundle Test', team: teamId, role: 'operator' }),
    'disposable-bundle-test-password',
  ]);
  const agent = getAgent(server);
  await agent
    .post('/login/password')
    .send({ email, password: 'disposable-bundle-test-password' })
    .expect(303);
  return agent;
};
