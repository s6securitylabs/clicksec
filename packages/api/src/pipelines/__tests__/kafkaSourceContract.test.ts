import { renderSource } from '@/pipelines/compilerSources';
import { pipelineSecretReferenceNames } from '@/pipelines/pipelineSecretReferences';
import { parsePipelineDefinition, PipelineSchema } from '@/pipelines/schema';

const reference = (name: string) => ({ secretRef: { kind: 'env', name } });
const source = {
  name: 'input',
  kind: 'kafka',
  brokers: ['broker:9093'],
  topic: 'security-events',
};
const owner = {
  teamId: '507f1f77bcf86cd799439011',
  pipelineId: '507f1f77bcf86cd799439012',
};
const definition = (fields: Record<string, unknown> = {}) =>
  parsePipelineDefinition({
    schemaVersion: 1,
    version: 1,
    name: 'Kafka source contract',
    enabled: true,
    target: { role: 'edge' },
    sources: [{ ...source, ...fields }],
    processors: [],
    routes: [{ from: 'input', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  });

describe('bounded managed Kafka input contract', () => {
  it('marks broker offsets only after successful downstream admission', () => {
    expect(renderSource(definition().sources[0], owner)).toMatchObject({
      message_marking: {
        after: true,
        on_error: false,
        on_permanent_error: false,
      },
      error_backoff: {
        enabled: true,
        initial_interval: '1s',
        max_interval: '10s',
        max_elapsed_time: '0s',
      },
    });
  });

  it.each(['otlp_proto', 'otlp_json', 'raw', 'text'])(
    'round trips the maintained %s decoder and bounded offset policy',
    encoding => {
      const saved = definition({ encoding, initialOffset: 'earliest' });
      expect(saved.sources[0]).toMatchObject({
        encoding,
        initialOffset: 'earliest',
      });
      expect(renderSource(saved.sources[0], owner)).toMatchObject({
        logs: { encoding, topics: ['security-events'] },
        initial_offset: 'earliest',
      });
      expect(
        parsePipelineDefinition(JSON.parse(JSON.stringify(saved))),
      ).toEqual(saved);
    },
  );

  it('uses verified system trust when TLS is enabled without an owned CA reference', () => {
    expect(
      renderSource(definition({ tls: {} }).sources[0], owner),
    ).toMatchObject({
      tls: {
        insecure: false,
        insecure_skip_verify: false,
        min_version: '1.2',
      },
    });
  });

  it.each(['metrics', 'traces'])(
    'refuses routing the logs-only Kafka input to a %s-only destination',
    signal => {
      for (const encoding of ['otlp_proto', 'otlp_json', 'raw', 'text']) {
        const saved = definition({ encoding });
        const result = PipelineSchema.safeParse({
          ...saved,
          destinations: [
            {
              destinationId: '60000000-0000-4000-8000-000000000001',
              name: 'gateway',
              kind: 'clickhouse',
              enabled: true,
              signals: [signal],
            },
          ],
        });
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: ['routes', 0, 'to'],
              }),
            ]),
          );
      }
    },
  );

  it('keeps server trust separate from a paired client certificate and resolves only owned secret names', () => {
    const saved = definition({
      tls: {
        ca: reference('KAFKA_SERVER_CA'),
        client: {
          certificate: reference('KAFKA_CLIENT_CERT'),
          key: reference('KAFKA_CLIENT_KEY'),
        },
      },
      sasl: {
        mechanism: 'scram_sha_512',
        username: 'source-user',
        password: reference('KAFKA_PASSWORD'),
      },
    });
    expect([...pipelineSecretReferenceNames(saved)].sort()).toEqual([
      'KAFKA_CLIENT_CERT',
      'KAFKA_CLIENT_KEY',
      'KAFKA_PASSWORD',
      'KAFKA_SERVER_CA',
    ]);
    expect(renderSource(saved.sources[0], owner)).toMatchObject({
      tls: {
        ca_pem: '${env:KAFKA_SERVER_CA}',
        cert_pem: '${env:KAFKA_CLIENT_CERT}',
        key_pem: '${env:KAFKA_CLIENT_KEY}',
        insecure: false,
        insecure_skip_verify: false,
      },
      auth: {
        sasl: {
          mechanism: 'SCRAM-SHA-512',
          password: '${env:KAFKA_PASSWORD}',
        },
      },
    });
  });

  it.each([
    { encoding: 'json' },
    { encoding: 'arbitrary_decoder/component' },
    { initialOffset: 'reset-to-zero' },
    { topic: '^security-.*' },
    { topic: 'security events' },
    { topic: '..' },
    { tls: { insecureSkipVerify: true } },
    { tls: { insecure: true } },
    { tls: { caFile: '/etc/platform-private-ca.pem' } },
    { tls: { ca: '-----BEGIN CERTIFICATE-----' } },
    { tls: { client: { certificate: reference('CLIENT') } } },
    { tls: { client: { key: reference('CLIENT') } } },
    { tls: { ca: reference('platform.secret') } },
  ])('refuses unsupported encodings or unsafe TLS input %#', fields => {
    expect(() => definition(fields)).toThrow();
  });
});
