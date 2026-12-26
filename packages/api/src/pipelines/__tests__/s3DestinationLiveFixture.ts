import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';

const run = promisify(execFile);

export const access = 'clicksec-s3-proof-access';
export const secret = 'clicksec-s3-proof-secret-placeholder';
export const bucket = 'clicksec-p3-s3-proof';

export const createRustfsFixture = async (
  directory: string,
  port: number,
  image: string,
) => {
  const container = `clicksec-p3-s3-${process.pid}`;
  const volume = `${container}-data`;
  const cert = join(directory, 'rustfs_cert.pem');
  const key = join(directory, 'rustfs_key.pem');
  const masterKey = randomBytes(32).toString('base64');
  const url = `https://localhost:${port}`;
  let createdVolume = false;
  let createdContainer = false;
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ]);
  // The pinned RustFS image runs as uid 10001 and reads mounted TLS files.
  await run('chmod', ['0755', directory]);
  await run('chmod', ['0644', key]);
  const signed = [
    '--silent',
    '--show-error',
    '--max-time',
    '5',
    '--cacert',
    cert,
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '--user',
    `${access}:${secret}`,
  ];
  const request = (resource: string) =>
    run('curl', [...signed, '--fail-with-body', `${url}/${resource}`]);
  const start = async () => {
    await run('docker', [
      'volume',
      'create',
      '--label',
      'clicksec.runtime.owner=clicksec-p3-s3-proof',
      volume,
    ]);
    createdVolume = true;
    await run(
      'docker',
      [
        'run',
        '-d',
        '--pull',
        'never',
        '--memory',
        '512m',
        '--name',
        container,
        '--label',
        'clicksec.runtime.owner=clicksec-p3-s3-proof',
        '--mount',
        `type=volume,src=${volume},dst=/data`,
        '--mount',
        `type=bind,src=${directory},dst=/opt/tls,readonly`,
        '-p',
        `127.0.0.1:${port}:9000`,
        '-e',
        `RUSTFS_ACCESS_KEY=${access}`,
        '-e',
        `RUSTFS_SECRET_KEY=${secret}`,
        '-e',
        'RUSTFS_TLS_PATH=/opt/tls',
        '-e',
        'RUSTFS_VOLUMES=/data',
        '-e',
        'RUSTFS_SSE_S3_MASTER_KEY',
        image,
      ],
      {
        env: { ...process.env, RUSTFS_SSE_S3_MASTER_KEY: masterKey },
      },
    );
    createdContainer = true;
    await waitFor(async () => {
      const { stdout } = await run('curl', [
        '--silent',
        '--show-error',
        '--max-time',
        '3',
        '--cacert',
        cert,
        `${url}/health`,
      ]);
      return JSON.parse(stdout).status === 'ok';
    });
    let bucketStatus = '';
    try {
      await waitFor(async () => {
        const { stdout } = await run('curl', [
          ...signed,
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          '-X',
          'PUT',
          `${url}/${bucket}`,
        ]);
        bucketStatus = stdout.trim();
        return bucketStatus === '200';
      });
    } catch {
      throw new Error(`RustFS bucket creation failed: HTTP ${bucketStatus}`);
    }
    const encryption =
      '<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>';
    const configured = await run('curl', [
      ...signed,
      '-H',
      'Content-Type: application/xml',
      '-X',
      'PUT',
      '--data-binary',
      encryption,
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      `${url}/${bucket}?encryption`,
    ]);
    if (configured.stdout.trim() !== '200')
      throw new Error(
        `RustFS default encryption failed: HTTP ${configured.stdout.trim()}`,
      );
  };
  const close = async () => {
    if (createdContainer) await run('docker', ['rm', '-f', '-v', container]);
    if (createdVolume) await run('docker', ['volume', 'rm', volume]);
  };
  return { cert, url, request, start, close };
};
