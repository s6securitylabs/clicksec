import { randomBytes } from 'node:crypto';

import mongoose from 'mongoose';

import {
  availablePort,
  execFile,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';

/** This fixture only mutates its newly created, uniquely labelled container. */
export async function createLakePipelineMongoFixture(
  options: { testCommands?: boolean; bounded?: boolean } = {},
) {
  const owner = `clicksec-lake-persistence-${process.pid}-${randomBytes(4).toString('hex')}`;
  const name = `${owner}-mongo`;
  const port = await availablePort();
  let started = false;
  const close = async () => {
    await mongoose.disconnect();
    if (started) await execFile('docker', ['rm', '-f', name]);
  };
  try {
    await execFile('docker', [
      'run',
      '-d',
      '--pull',
      'never',
      '--name',
      name,
      ...(options.bounded
        ? ['--cpus', '1', '--memory', '512m', '--memory-swap', '512m']
        : []),
      '--label',
      `clicksec.runtime.owner=${owner}`,
      '--network',
      'host',
      'mongo:8.0-noble',
      'mongod',
      '--replSet',
      'lakePersistence',
      '--port',
      String(port),
      '--bind_ip',
      '127.0.0.1',
      ...(options.testCommands
        ? ['--setParameter', 'enableTestCommands=1']
        : []),
    ]);
    started = true;
    const command = (script: string) =>
      execFile('docker', [
        'exec',
        name,
        'mongosh',
        '--quiet',
        '--port',
        String(port),
        '--eval',
        script,
      ]);
    await waitFor(async () => {
      await command('db.adminCommand({ping:1})');
      return true;
    }, 60000);
    await command(
      `rs.initiate({_id:'lakePersistence',members:[{_id:0,host:'127.0.0.1:${port}'}]})`,
    );
    await waitFor(async () =>
      (await command('db.hello().isWritablePrimary')).stdout.includes('true'),
    );
    await mongoose.connect(
      `mongodb://127.0.0.1:${port}/${owner}?replicaSet=lakePersistence`,
    );
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
