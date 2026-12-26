import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const exec = promisify(execFile);
/** Only fresh owned fixture files and fixed OpenSSL commands leave this helper. */
export async function createCertificateFixture() {
  const files = await createOwnedFileFixture('clicksec-certificate-proof-');
  const run = (...args: string[]) =>
    exec('/usr/bin/openssl', args, {
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
  const path = files.path;
  try {
    for (const name of ['server', 'client', 'foreign']) {
      await run(
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-subj',
        `/CN=isolated-${name}-trust`,
        '-days',
        '3',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,keyCertSign,cRLSign',
        '-keyout',
        path(`${name}-ca.key`),
        '-out',
        path(`${name}-ca.crt`),
      );
      await files.chmod(path(`${name}-ca.crt`), 0o600);
    }
    await run(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-keyout',
      path('server.key'),
      '-out',
      path('server.csr'),
    );
    await files.write(
      path('server.extensions'),
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n',
    );
    await run(
      'x509',
      '-req',
      '-in',
      path('server.csr'),
      '-CA',
      path('server-ca.crt'),
      '-CAkey',
      path('server-ca.key'),
      '-set_serial',
      '1',
      '-days',
      '2',
      '-extfile',
      path('server.extensions'),
      '-out',
      path('server.crt'),
    );
    await files.chmod(path('server.crt'), 0o600);
    const client = async (leaf: string, expired = false) => {
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(leaf))
        throw new Error('Invalid client fixture leaf');
      await run(
        'req',
        '-new',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-subj',
        '/CN=untrusted-caller-subject',
        '-keyout',
        path(`${leaf}.key`),
        '-out',
        path(`${leaf}.csr`),
      );
      if (expired) {
        await files.write(
          path(`${leaf}.extensions`),
          'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n',
        );
        await run(
          'x509',
          '-req',
          '-in',
          path(`${leaf}.csr`),
          '-CA',
          path('client-ca.crt'),
          '-CAkey',
          path('client-ca.key'),
          '-set_serial',
          '99',
          '-days',
          '-1',
          '-extfile',
          path(`${leaf}.extensions`),
          '-out',
          path(`${leaf}.crt`),
        );
      }
      return {
        csr: await files.readBytes(path(`${leaf}.csr`)),
        key: await files.read(path(`${leaf}.key`)),
        ...(expired
          ? { certificate: await files.read(path(`${leaf}.crt`)) }
          : {}),
      };
    };
    return {
      files,
      path,
      client,
      run,
      issuer: {
        certificateFile: path('client-ca.crt'),
        keyFile: path('client-ca.key'),
        generation: 1,
        lifetimeHours: 1,
      },
      policy: (endpoint: string) => ({
        version: 1,
        endpoint,
        serverTrustCAFile: path('server-ca.crt'),
        tls: {
          certificateFile: path('server.crt'),
          keyFile: path('server.key'),
          clientCAFile: path('client-ca.crt'),
        },
        issuer: {
          certificateFile: path('client-ca.crt'),
          keyFile: path('client-ca.key'),
          generation: 1,
          lifetimeHours: 1,
        },
      }),
    };
  } catch (error) {
    await files.close();
    throw error;
  }
}
