import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const run = promisify(execFile);
const image = 'apache/kafka:4.3.1';
const topic = 'clicksec-proof';
const metricTopic = 'clicksec-metrics-proof';
const traceTopic = 'clicksec-traces-proof';
const password = 'clicksec-kafka-fixture-password-only';
const storePassword = 'clicksec-kafka-fixture-keystore-only';

export const createKafkaFixture = async (directory: string, port: number) => {
  const name = `clicksec-p3-kafka-${process.pid}`;
  const cert = join(directory, 'broker.crt');
  const key = join(directory, 'broker.key');
  const store = join(directory, 'broker.p12');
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
  await run(
    'openssl',
    [
      'pkcs12',
      '-export',
      '-in',
      cert,
      '-inkey',
      key,
      '-out',
      store,
      '-name',
      'broker',
      '-passout',
      'env:CLICKSEC_KAFKA_STORE_PASSWORD',
    ],
    { env: { ...process.env, CLICKSEC_KAFKA_STORE_PASSWORD: storePassword } },
  );
  await writeConfinedFile(
    directory,
    join(directory, 'keystore.creds'),
    storePassword,
  );
  await writeConfinedFile(
    directory,
    join(directory, 'key.creds'),
    storePassword,
  );
  await writeConfinedFile(
    directory,
    join(directory, 'broker_jaas.conf'),
    `KafkaServer {
      org.apache.kafka.common.security.plain.PlainLoginModule required username="admin" password="admin-fixture-only" user_collector="${password}";
      org.apache.kafka.common.security.scram.ScramLoginModule required username="admin" password="admin-fixture-only";
    };\n`,
  );
  let started = false;
  const admin = (args: string[]) =>
    run('docker', [
      'exec',
      name,
      `/opt/kafka/bin/${args[0]}`,
      ...args.slice(1),
    ]);
  const start = async () => {
    await run('docker', [
      'run',
      '-d',
      '--pull',
      'never',
      '--memory',
      '1g',
      // The secrets folder is private to whoever runs the test, and that is
      // not always the image's own user.
      '--user',
      '0:0',
      '-e',
      'KAFKA_HEAP_OPTS=-Xms256m -Xmx512m',
      '--name',
      name,
      '--label',
      'clicksec.runtime.owner=clicksec-p3-kafka-proof',
      '--mount',
      `type=bind,src=${directory},dst=/etc/kafka/secrets,readonly`,
      '-p',
      `127.0.0.1:${port}:9093`,
      '-e',
      'KAFKA_NODE_ID=1',
      '-e',
      'KAFKA_PROCESS_ROLES=broker,controller',
      '-e',
      'KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:19093',
      '-e',
      'KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER',
      '-e',
      'KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,INTERNAL:PLAINTEXT,SASL_SSL:SASL_SSL',
      '-e',
      'KAFKA_LISTENERS=CONTROLLER://:19093,INTERNAL://:19092,SASL_SSL://:9093',
      '-e',
      `KAFKA_ADVERTISED_LISTENERS=INTERNAL://localhost:19092,SASL_SSL://localhost:${port}`,
      '-e',
      'KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL',
      '-e',
      'KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1',
      '-e',
      'KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1',
      '-e',
      'KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1',
      '-e',
      'KAFKA_LOG_DIRS=/tmp/kraft-combined-logs',
      '-e',
      'CLUSTER_ID=4L6g3nShT-eMCtK--X86sw',
      '-e',
      'KAFKA_SASL_ENABLED_MECHANISMS=PLAIN,SCRAM-SHA-256,SCRAM-SHA-512',
      '-e',
      'KAFKA_OPTS=-Djava.security.auth.login.config=/etc/kafka/secrets/broker_jaas.conf',
      '-e',
      'KAFKA_SSL_KEYSTORE_FILENAME=broker.p12',
      '-e',
      'KAFKA_SSL_KEYSTORE_TYPE=PKCS12',
      '-e',
      'KAFKA_SSL_KEYSTORE_CREDENTIALS=keystore.creds',
      '-e',
      'KAFKA_SSL_KEY_CREDENTIALS=key.creds',
      '-e',
      'KAFKA_SSL_CLIENT_AUTH=none',
      image,
    ]);
    started = true;
    await waitFor(async () => {
      try {
        await admin([
          'kafka-topics.sh',
          '--bootstrap-server',
          'localhost:19092',
          '--list',
        ]);
        return true;
      } catch {
        return false;
      }
    }, 60_000);
    for (const name of [topic, metricTopic, traceTopic]) {
      await admin([
        'kafka-topics.sh',
        '--bootstrap-server',
        'localhost:19092',
        '--create',
        '--if-not-exists',
        '--topic',
        name,
        '--partitions',
        '1',
        '--replication-factor',
        '1',
      ]);
    }
    for (const mechanism of ['SCRAM-SHA-256', 'SCRAM-SHA-512']) {
      await admin([
        'kafka-configs.sh',
        '--bootstrap-server',
        'localhost:19092',
        '--alter',
        '--add-config',
        `${mechanism}=[iterations=8192,password=${password}]`,
        '--entity-type',
        'users',
        '--entity-name',
        'collector',
      ]);
    }
  };
  const offset = async (name = topic) => {
    const { stdout } = await admin([
      'kafka-get-offsets.sh',
      '--bootstrap-server',
      'localhost:19092',
      '--topic',
      name,
    ]);
    const parts = stdout.trim().split(':');
    if (parts.length !== 3 || parts[0] !== name || parts[1] !== '0')
      throw new Error(`Unexpected Kafka offset: ${stdout}`);
    const value = Number(parts[2]);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`Invalid Kafka offset: ${stdout}`);
    return value;
  };
  const consume = (name = topic, maxMessages = 1) =>
    admin([
      'kafka-console-consumer.sh',
      '--bootstrap-server',
      'localhost:19092',
      '--topic',
      name,
      '--from-beginning',
      '--max-messages',
      String(maxMessages),
      '--timeout-ms',
      '20000',
    ]);
  const close = async () => {
    if (started) await run('docker', ['rm', '-f', '-v', name]);
  };
  return {
    cert,
    port,
    topic,
    metricTopic,
    traceTopic,
    password,
    start,
    offset,
    consume,
    close,
  };
};
