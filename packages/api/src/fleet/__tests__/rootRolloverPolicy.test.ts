import { createPrivateKey, X509Certificate } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { createCertificateFixture } from '@/fleet/__tests__/certificateFixture';
import {
  getConnectionConfig,
  loadConnectionTLS,
  parseConnectionConfig,
  type RootRolloverDescriptor,
} from '@/fleet/connectionConfig';
import {
  getRootRolloverAuthority,
  refuseRootRolloverPolicyOmission,
} from '@/fleet/rootRollover';
import {
  previewRootRolloverTLS,
  type RootRolloverStage,
} from '@/fleet/rootRolloverPolicy';

jest.mock('@/fleet/rootRollover', () => ({
  getRootRolloverAuthority: jest.fn(),
  refuseRootRolloverPolicyOmission: jest.fn(),
}));

describe('root rollover TLS material selection', () => {
  const fixtures: Awaited<ReturnType<typeof createCertificateFixture>>[] = [];
  let descriptor: RootRolloverDescriptor;

  beforeAll(async () => {
    fixtures.push(await createCertificateFixture());
    fixtures.push(await createCertificateFixture());
    const material = (
      fixture: (typeof fixtures)[number],
      generation: number,
    ) => ({
      server: {
        generation,
        caFile: fixture.path('server-ca.crt'),
        certificateFile: fixture.path('server.crt'),
        keyFile: fixture.path('server.key'),
      },
      client: { ...fixture.issuer, generation },
    });
    descriptor = {
      version: 2,
      endpoint: 'https://127.0.0.1/v1/opamp',
      operationId: '11111111-1111-4111-8111-111111111111',
      materials: {
        old: material(fixtures[0], 1),
        next: material(fixtures[1], 2),
      },
    };
  });

  afterAll(async () => {
    for (const fixture of fixtures) {
      const directory = dirname(fixture.path('server.crt'));
      await fixture.files.close();
      await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('refuses ordinary version 2 TLS loading without an authoritative durable job', async () => {
    const policy = parseConnectionConfig(descriptor);
    await expect(
      loadConnectionTLS(policy as Parameters<typeof loadConnectionTLS>[0]),
    ).rejects.toThrow('Root rollover requires an authoritative durable job');
  });

  it('loads explicit version 2 stage material only through its authoritative durable job', async () => {
    const file = fixtures[0].path('rollover.json');
    await fixtures[0].files.write(file, JSON.stringify(descriptor));
    const tls = await previewRootRolloverTLS(descriptor, 'converge');
    jest.mocked(getRootRolloverAuthority).mockResolvedValue({
      job: { _id: descriptor.operationId, stage: 'converge' } as Awaited<
        ReturnType<typeof getRootRolloverAuthority>
      >['job'],
      tls,
    });
    const previous = process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
    process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = file;
    try {
      const policy = await getConnectionConfig();
      expect(policy?.version).toBe(2);
      expect(await loadConnectionTLS(policy!)).toEqual(tls);
      expect(getRootRolloverAuthority).toHaveBeenCalledWith(descriptor);
    } finally {
      if (previous === undefined)
        delete process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
      else process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = previous;
      jest.mocked(getRootRolloverAuthority).mockReset();
    }
  });
  it('refuses policy omission and version 1 downgrade when durable root authority remains', async () => {
    const file = fixtures[0].path('legacy-policy.json');
    await fixtures[0].files.write(
      file,
      JSON.stringify(fixtures[0].policy(descriptor.endpoint)),
    );
    const previous = process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
    jest
      .mocked(refuseRootRolloverPolicyOmission)
      .mockRejectedValue(
        new Error('Durable root rollover requires its exact version 2 policy'),
      );
    try {
      delete process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
      await expect(getConnectionConfig()).rejects.toThrow(
        'exact version 2 policy',
      );
      process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = file;
      await expect(getConnectionConfig()).rejects.toThrow(
        'Private OpAMP connection configuration unavailable',
      );
    } finally {
      if (previous === undefined)
        delete process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
      else process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = previous;
      jest.mocked(refuseRootRolloverPolicyOmission).mockReset();
    }
  });

  it.each(['overlap', 'converge', 'retire'] as const)(
    'selects exactly the explicit %s materials without activating a server',
    async stage => {
      const selected = await previewRootRolloverTLS(descriptor, stage);
      const fixture = fixtures[stage === 'overlap' ? 0 : 1];
      expect(selected.cert).toBe(
        await fixture.files.read(fixture.path('server.crt')),
      );
      expect(
        new X509Certificate(selected.cert).checkPrivateKey(
          createPrivateKey(selected.key),
        ),
      ).toBe(true);
      expect(selected.issuer.generation).toBe(stage === 'overlap' ? 1 : 2);
      expect(selected.issuerCA).toBe(
        await fixture.files.read(fixture.path('client-ca.crt')),
      );
      expect(selected.clientCA.match(/BEGIN CERTIFICATE/g)?.length).toBe(
        stage === 'retire' ? 1 : 2,
      );
      expect(selected.serverCA.match(/BEGIN CERTIFICATE/g)?.length).toBe(
        stage === 'retire' ? 1 : 2,
      );
      expect(selected.policyDigest).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it('has no default stage or implicit retirement selection', async () => {
    await expect(
      previewRootRolloverTLS(
        descriptor,
        undefined as unknown as RootRolloverStage,
      ),
    ).rejects.toThrow('Explicit root rollover stage required');
  });

  it('binds the exact file bytes while keeping the digest stable across stages', async () => {
    const overlap = await previewRootRolloverTLS(descriptor, 'overlap');
    const converge = await previewRootRolloverTLS(descriptor, 'converge');
    expect(converge.policyDigest).toBe(overlap.policyDigest);
    const path = fixtures[1].path('server-ca.crt');
    const original = await fixtures[1].files.read(path);
    try {
      await fixtures[1].files.write(path, original + '\n');
      const changed = await previewRootRolloverTLS(descriptor, 'converge');
      expect(changed.policyDigest).not.toBe(converge.policyDigest);
    } finally {
      await fixtures[1].files.write(path, original);
    }
  });

  it('refuses a client issuer key which does not match its dedicated root', async () => {
    const changed = structuredClone(descriptor);
    changed.materials.next.client.keyFile = fixtures[1].path('foreign-ca.key');
    await expect(previewRootRolloverTLS(changed, 'overlap')).rejects.toThrow(
      'Private root rollover material unavailable',
    );
  });

  it('refuses a server leaf signed by another root', async () => {
    const changed = structuredClone(descriptor);
    changed.materials.next.server.caFile = fixtures[1].path('foreign-ca.crt');
    await expect(previewRootRolloverTLS(changed, 'converge')).rejects.toThrow(
      'Private root rollover material unavailable',
    );
  });

  it('refuses different CA certificates which reuse an old root public key', async () => {
    const file = fixtures[1].path('same-key-root.crt');
    await fixtures[1].run(
      'req',
      '-x509',
      '-key',
      fixtures[0].path('server-ca.key'),
      '-subj',
      '/CN=another-root-same-key',
      '-days',
      '3',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-out',
      file,
    );
    await fixtures[1].files.chmod(file, 0o600);
    const changed = structuredClone(descriptor);
    changed.materials.next.server.caFile = file;
    await expect(previewRootRolloverTLS(changed, 'converge')).rejects.toThrow(
      'Private root rollover material unavailable',
    );
  });

  it.each([
    [
      'an operator-supplied stage',
      (value: RootRolloverDescriptor) => ({ ...value, stage: 'retire' }),
    ],
    [
      'plaintext transport',
      (value: RootRolloverDescriptor) => ({
        ...value,
        endpoint: 'http://127.0.0.1/v1/opamp',
      }),
    ],
    [
      'a reused client generation',
      (value: RootRolloverDescriptor) => {
        value.materials.next.client.generation =
          value.materials.old.client.generation;
        return value;
      },
    ],
    [
      'an unsafe server generation',
      (value: RootRolloverDescriptor) => {
        value.materials.next.server.generation = Number.MAX_SAFE_INTEGER + 1;
        return value;
      },
    ],
    [
      'aliased issuer and leaf key paths',
      (value: RootRolloverDescriptor) => {
        value.materials.next.client.keyFile =
          value.materials.next.server.keyFile;
        return value;
      },
    ],
  ] as const)('refuses %s in the fixed descriptor', (_name, mutate) => {
    expect(() =>
      parseConnectionConfig(mutate(structuredClone(descriptor))),
    ).toThrow();
  });
});
