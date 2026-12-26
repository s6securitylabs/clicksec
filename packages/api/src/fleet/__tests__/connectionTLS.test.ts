import { createCertificateFixture } from '@/fleet/__tests__/certificateFixture';
import {
  loadConnectionTLS,
  parseConnectionConfig,
} from '@/fleet/connectionConfig';

describe('distinct native OpAMP server and client trust', () => {
  let fixture: Awaited<ReturnType<typeof createCertificateFixture>>;
  beforeAll(async () => {
    fixture = await createCertificateFixture();
  });
  afterAll(async () => {
    await fixture.files.close();
  });
  it('loads a current server-auth leaf and the independent client issuer', async () => {
    const policy = parseConnectionConfig(
      fixture.policy('https://127.0.0.1/v1/opamp'),
    );
    const tls = await loadConnectionTLS(policy);
    expect(tls?.serverCA).toBe(
      await fixture.files.read(fixture.path('server-ca.crt')),
    );
    expect(tls?.clientCA).toBe(
      await fixture.files.read(fixture.path('client-ca.crt')),
    );
  });
  it('refuses an unrelated server trust anchor, a wrong private key or overlapping client/server trust', async () => {
    const policy = parseConnectionConfig(
      fixture.policy('https://127.0.0.1/v1/opamp'),
    );
    if (policy.version !== 1 || !policy.tls)
      throw new Error(
        'This trust fixture requires a complete version 1 policy',
      );
    for (const unsafe of [
      { ...policy, serverTrustCAFile: fixture.path('foreign-ca.crt') },
      {
        ...policy,
        tls: { ...policy.tls!, keyFile: fixture.path('client-ca.key') },
      },
      { ...policy, serverTrustCAFile: fixture.path('client-ca.crt') },
    ])
      expect(
        await loadConnectionTLS(unsafe).then(
          () => 'accepted',
          () => 'refused',
        ),
      ).toBe('refused');
  });
  it('refuses extra certificate blocks in every dedicated trust/leaf input', async () => {
    await fixture.files.write(
      fixture.path('mixed-server-ca.crt'),
      (await fixture.files.read(fixture.path('server-ca.crt'))) +
        '\n' +
        (await fixture.files.read(fixture.path('client-ca.crt'))),
    );
    await fixture.files.write(
      fixture.path('mixed-client-ca.crt'),
      (await fixture.files.read(fixture.path('client-ca.crt'))) +
        '\n' +
        (await fixture.files.read(fixture.path('server-ca.crt'))),
    );
    await fixture.files.write(
      fixture.path('mixed-server.crt'),
      (await fixture.files.read(fixture.path('server.crt'))) +
        '\n' +
        (await fixture.files.read(fixture.path('client-ca.crt'))),
    );
    const base = fixture.policy('https://127.0.0.1/v1/opamp');
    for (const input of [
      { ...base, serverTrustCAFile: fixture.path('mixed-server-ca.crt') },
      {
        ...base,
        tls: { ...base.tls, clientCAFile: fixture.path('mixed-client-ca.crt') },
        issuer: {
          ...base.issuer,
          certificateFile: fixture.path('mixed-client-ca.crt'),
        },
      },
      {
        ...base,
        tls: { ...base.tls, certificateFile: fixture.path('mixed-server.crt') },
      },
    ]) {
      const policy = parseConnectionConfig(input);
      expect(
        await loadConnectionTLS(policy).then(
          () => 'accepted',
          () => 'refused',
        ),
      ).toBe('refused');
    }
  });
  it('refuses differently named server/client CAs which reuse one signing key', async () => {
    const path = fixture.path;
    await fixture.run(
      'req',
      '-x509',
      '-key',
      path('client-ca.key'),
      '-subj',
      '/CN=different-server-root-same-key',
      '-days',
      '2',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-out',
      path('shared-key-server-ca.crt'),
    );
    await fixture.run(
      'x509',
      '-req',
      '-in',
      path('server.csr'),
      '-CA',
      path('shared-key-server-ca.crt'),
      '-CAkey',
      path('client-ca.key'),
      '-set_serial',
      '103',
      '-days',
      '1',
      '-extfile',
      path('server.extensions'),
      '-out',
      path('shared-key-server.crt'),
    );
    for (const file of ['shared-key-server-ca.crt', 'shared-key-server.crt'])
      await fixture.files.chmod(path(file), 0o600);
    const base = fixture.policy('https://127.0.0.1/v1/opamp');
    const policy = parseConnectionConfig({
      ...base,
      serverTrustCAFile: path('shared-key-server-ca.crt'),
      tls: { ...base.tls, certificateFile: path('shared-key-server.crt') },
    });
    expect(
      await loadConnectionTLS(policy).then(
        () => 'accepted',
        () => 'refused',
      ),
    ).toBe('refused');
  });
});
