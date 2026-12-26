import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { nativeProductDocker } from '@/lake/testSupport/nativeProductDocker';

export function nativeProductBaseDocker(
  prefix: string,
  hotName: string,
  encryptionKey: string,
) {
  const resources = nativeProductDocker(
    prefix,
    async args =>
      (
        await execFile('docker', args, {
          env: { ...process.env, RUSTFS_SSE_S3_MASTER_KEY: encryptionKey },
          timeout: 120000,
        })
      ).stdout,
  );
  return {
    close: resources.close,
    launch: (name: string, args: string[]) => {
      const memory = name === hotName ? '1g' : '512m';
      return resources.create('container', name, [
        '-d',
        '--cpus',
        '1',
        '--memory',
        memory,
        '--memory-swap',
        memory,
        ...args,
      ]);
    },
  };
}
